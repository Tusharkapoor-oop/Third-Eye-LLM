/**
 * Stability probe for the MCP tools, not the engine.
 *
 * `test/stability.mjs` drove raw engine programmes and got the call shape wrong.
 * This drives the *tool surface* the agent actually uses, repeatedly, and reports
 * which call fails and with what. Use it to separate "the engine is flaky" from
 * "one tool builds a bad programme".
 *
 *   node test/tool-stability.mjs [runs]
 */
import { createServer } from "node:http";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const RUNS = Number(process.argv[2] ?? 5);

const PAGE = `<!doctype html><html><head><title>Stability</title></head>
<body><input id="f" /><button id="b" onclick="document.getElementById('o').textContent='clicked'">Go</button>
<p id="o">idle</p></body></html>`;

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

const CALL_TIMEOUT = 200_000;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL("../bin/ai-browser-mcp.mjs", import.meta.url).pathname.replace(/^\//, "")],
  stderr: "pipe",
  env: { ...process.env, AI_BROWSER_HEADLESS: "1" },
});
const client = new Client({ name: "tool-stability", version: "1.0.0" });
await client.connect(transport);

const failures = [];

for (let i = 0; i < RUNS; i += 1) {
  const space = `toolstab-${Date.now()}-${i}`;
  const steps = [];

  const record = async (name, args) => {
    const r = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT });
    if (r.isError) {
      const d = r.structuredContent ?? {};
      steps.push(`FAIL ${name}: ${(d.error ?? d.detail ?? JSON.stringify(d)).toString().slice(0, 220)}`);
      return null;
    }
    return r.structuredContent ?? {};
  };

  const open = await record("browser_open", { url: BASE, space, max_chars: 500 });
  if (open) {
    await record("browser_type", { space, target: "#f", text: "hello" });
    await record("browser_press", { space, key: "Escape" });
    await record("browser_press", { space, key: "Tab" });
    await record("browser_click", { space, target: "#b", allow_mutation: true });
    await record("browser_extract", {
      space,
      expression: "return document.getElementById('o').textContent;",
    });
    const tab = await record("browser_tabs", { space, action: "new", url: `${BASE}?t=1` });
    if (tab?.opened?.label) {
      await record("browser_tabs", { space, action: "close", label: tab.opened.label });
    }
  }
  await client.callTool({ name: "browser_finish", arguments: { space, keep: [] } }).catch(() => {});

  process.stdout.write(`  run ${i + 1}: ${steps.length ? steps.join("; ") : "ok"}\n`);
  failures.push(...steps);
}

await client.callTool({ name: "browser_status", arguments: {} }).catch(() => {});
await client.close();
server.close();

process.stdout.write(`\n${failures.length} failure(s) over ${RUNS} runs\n`);
process.exit(failures.length === 0 ? 0 : 1);
