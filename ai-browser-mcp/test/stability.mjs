/**
 * Stability probe: is the engine flaky, or is the test?
 *
 * The interaction suite intermittently failed `browser_press` and
 * `browser_tabs`. Before changing anything, measure how often the primitive
 * itself fails: run the same tiny programme (open → press → done) repeatedly and
 * count failures. A low rate means the engine is fine and the test needs
 * patience; a high rate means something is wrong underneath.
 *
 *   node test/stability.mjs [runs]
 */
import { spawnSync } from "node:child_process";

const CLI = "C:/Users/ACER/tools/agenticbrowser/package/ego-linux/bin/ego-browser.mjs";
const RUNS = Number(process.argv[2] ?? 6);

const programme = `
const task = await taskSpace("stability-" + Date.now());
const page = await task.page("p1");
await page.goto("https://example.com");
console.log("TITLE:" + (await page.title()));
// Keyboard-only input: page.press takes a *selector* first, so the chord form
// lives on page.keyboard, which is what a real "send a key" means.
await page.keyboard.press("Escape");
console.log("PRESS:ok");
await task.finish({ keep: [] });
console.log("CLOSE:ok");
`;

let failed = 0;
for (let i = 0; i < RUNS; i += 1) {
  const r = spawnSync(process.execPath, [CLI, "nodejs", "-e", programme], {
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, EGO_LINUX_HEADLESS: "1" },
  });
  const out = r.stdout || "";
  const err = r.stderr || "";
  // Closing the space matters as much as the interaction: a programme that
  // leaves its space open leaks a renderer per run and eventually strands the
  // profile. Both halves are required for a pass.
  if (/PRESS:ok/.test(out) && /CLOSE:ok/.test(out)) {
    process.stdout.write(`  run ${i + 1}: ok\n`);
  } else {
    failed += 1;
    const line = (err.split(/\r?\n/).find((l) => /Error|Assertion|EBUSY/.test(l)) ?? "").trim();
    process.stdout.write(`  run ${i + 1}: FAILED exit=${r.status} ${line}\n`);
  }
}

process.stdout.write(`\n${RUNS - failed}/${RUNS} ok, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
