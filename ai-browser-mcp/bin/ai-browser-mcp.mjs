#!/usr/bin/env node
/**
 * ai-browser-mcp entry point.
 *
 * Normal use is stdio under an MCP host (OpenCode, Claude Code, Codex). The
 * `--doctor` flag prints installation and runtime state for troubleshooting
 * without starting the browser.
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { config, requireCli } from "../src/config.mjs";
import { createServer } from "../src/server.mjs";

const args = process.argv.slice(2);

if (args.includes("--doctor") || args.includes("-d")) {
  let cli = null;
  let error = null;
  try {
    cli = requireCli();
  } catch (e) {
    error = e.message;
  }
  const report = {
    ok: !error,
    cli,
    error,
    headless: config.headless,
    showCursor: config.showCursor,
    allowMutation: config.allowMutation,
    defaultTimeoutMs: config.defaultTimeoutMs,
    platform: process.platform,
    node: process.version,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(error ? 1 : 0);
}

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    [
      "ai-browser-mcp — background-first standalone browser for AI agents",
      "",
      "  ai-browser-mcp            serve MCP over stdio",
      "  ai-browser-mcp --doctor   print installation state",
      "  ai-browser-mcp --help     this message",
      "",
      "Environment:",
      "  AI_BROWSER_CLI             path to the ego-browser executable",
      "  AI_BROWSER_HEADLESS        1 (default) runs the browser with no window",
      "  AI_BROWSER_ALLOW_MUTATION  1 permits submit/buy/send without a per-call flag",
      "  AI_BROWSER_TIMEOUT_MS      default per-call ceiling (120000)",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

const handle = serveStdio(() => createServer(), {
  legacy: "serve",
  onerror: (error) => {
    process.stderr.write(`ai-browser-mcp error: ${error?.stack || error}\n`);
  },
});

async function shutdown() {
  await handle.close();
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
