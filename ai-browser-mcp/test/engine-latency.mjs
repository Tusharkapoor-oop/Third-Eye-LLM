/**
 * Does the engine respond at all, and how fast?
 *
 * When every MCP tool call hangs, the question is whether the tool layer or the
 * engine is stuck. This talks to the engine directly with a hard per-attempt
 * timeout so a hang is reported as a hang instead of waiting forever.
 *
 *   node test/engine-latency.mjs
 */
import { spawnSync } from "node:child_process";

const CLI = "C:/Users/ACER/tools/agenticbrowser/package/ego-linux/bin/ego-browser.mjs";
const SCRIPT = `
const task = await taskSpace("latency-" + Date.now());
const page = await task.page("p1");
await page.goto("https://example.com");
console.log("TITLE:" + (await page.title()));
`;

const steps = [
  ["status", ["--status"], 30_000],
  ["doctor", ["--doctor"], 120_000],
  ["programme", ["nodejs", "-e", SCRIPT], 180_000],
];

for (const [label, args, timeout] of steps) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout,
    env: { ...process.env, EGO_LINUX_HEADLESS: "1" },
  });
  const ms = Date.now() - started;
  const killed = r.error?.code === "ETIMEDOUT" || r.signal !== null;
  const head = `${(r.stdout || "").trim().split(/\r?\n/)[0] ?? ""}`.slice(0, 100);
  process.stdout.write(
    `${label}: ${killed ? "TIMED OUT" : `exit ${r.status}`} in ${ms}ms :: ${head || (r.stderr || "").trim().split(/\r?\n/)[0]}\n`,
  );
}
