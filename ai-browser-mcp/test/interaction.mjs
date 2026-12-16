#!/usr/bin/env node
/**
 * Interaction test: click, type, press, dialogs and popups.
 *
 * Serves a local fixture page over loopback so the assertions are deterministic
 * and nothing external is touched.
 *
 *   node test/interaction.mjs
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const PAGE = `<!doctype html>
<html><head><title>Fixture</title></head>
<body>
  <h1>Agent Fixture</h1>
  <form id="f" onsubmit="event.preventDefault();document.getElementById('out').textContent='HELLO '+document.getElementById('name').value;">
    <label for="name">Name</label>
    <input id="name" name="name" type="text">
    <button id="go" type="submit">Say hello</button>
  </form>
  <p id="out"></p>
  <ul id="list"><li>alpha</li><li>beta</li><li>gamma</li></ul>
</body></html>`;

const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const URL_BASE = `http://127.0.0.1:${port}/`;

const SPACE = `interact-${Date.now()}`;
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
  args: [fileURLToPath(new URL("../bin/ai-browser-mcp.mjs", import.meta.url))],
  stderr: "pipe",
  env: { ...process.env, AI_BROWSER_HEADLESS: "1" },
});

const client = new Client({ name: "interaction", version: "1.0.0" });
await client.connect(transport);

const payload = (r) => r.structuredContent ?? null;

process.stdout.write(`\nai-browser-mcp interaction test (${URL_BASE})\n\n`);

await check("browser_open loads the fixture", async () => {
  const r = await client.callTool({
    name: "browser_open",
    arguments: { url: URL_BASE, space: SPACE, max_chars: 4000 },
  });
  const d = payload(r);
  assert.ok(!r.isError, JSON.stringify(d));
  assert.equal(d.title, "Fixture");
  assert.match(String(d.snapshot), /Agent Fixture/);
});

await check("browser_type fills a field", async () => {
  const r = await client.callTool({
    name: "browser_type",
    arguments: { space: SPACE, target: "#name", text: "Nono" },
  });
  const d = payload(r);
  assert.ok(!r.isError, JSON.stringify(d));
});

await check("browser_click submits the form", async () => {
  const r = await client.callTool({
    name: "browser_click",
    arguments: { space: SPACE, target: "#go", allow_mutation: true },
  });
  const d = payload(r);
  assert.ok(!r.isError, JSON.stringify(d));
  assert.match(String(d.snapshot), /HELLO Nono/);
});

await check("browser_press sends a key", async () => {
  const r = await client.callTool({
    name: "browser_press",
    arguments: { space: SPACE, key: "Escape" },
  });
  assert.ok(!r.isError, JSON.stringify(payload(r)));
});

await check("browser_extract reads a list", async () => {
  const r = await client.callTool({
    name: "browser_extract",
    arguments: {
      space: SPACE,
      expression: "return [...document.querySelectorAll('#list li')].map(n => n.textContent);",
    },
  });
  const d = payload(r);
  assert.ok(!r.isError, JSON.stringify(d));
  assert.deepEqual(d.rows, ["alpha", "beta", "gamma"]);
});

await check("browser_tabs opens and closes a tab", async () => {
  const opened = payload(
    await client.callTool({
      name: "browser_tabs",
      arguments: { space: SPACE, action: "new", url: `${URL_BASE}?second=1` },
    }),
  );
  assert.ok(opened.opened?.label, "no label for new tab");

  const closed = payload(
    await client.callTool({
      name: "browser_tabs",
      arguments: { space: SPACE, action: "close", label: opened.opened.label },
    }),
  );
  assert.equal(closed.opened.closed, opened.opened.label);
});

await check("browser_finish closes the space", async () => {
  const r = await client.callTool({ name: "browser_finish", arguments: { space: SPACE, keep: [] } });
  assert.ok(!r.isError, JSON.stringify(payload(r)));
});

await client.close();
server.close();

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
