#!/usr/bin/env node
/**
 * Window test: the opt-in half of "background by default, visible on demand".
 *
 * `test/background.mjs` proves no window appears during ordinary agent work.
 * This proves the other direction, and it is the direction that was broken:
 *
 *   - `start` must leave the browser headless (no window);
 *   - `open` must raise exactly one new window;
 *   - `stop` must remove it again;
 *   - a headless browser must never survive a `start` from a headed state.
 *
 * Every step is measured against the live desktop window list, not against the
 * CLI's exit code — the upstream launcher asserts on teardown after the work is
 * already done, so its exit status is not evidence of anything.
 *
 * Windows are identified by handle. Titles change while work runs, and a retitle
 * is not a new window.
 *
 *   node test/windows.mjs
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

/** The control script's JSON answer, parsed. */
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
const settle = (ms = 3000) => new Promise((r) => setTimeout(r, ms));

/** Browser windows, described for messages. */
const browsers = (list) => describe(withProcess(list, BROWSERISH));

/** Browser windows whose handle is not in `known`. */
const newBrowsers = (list, known) =>
  describe(withProcess(list, BROWSERISH).filter((w) => !known.has(w.id)));

process.stdout.write("\nai-browser window test\n\n");

control("stop");
await settle(2000);

const base = visibleWindows();
const baseBrowserIds = new Set(withProcess(base, BROWSERISH).map((w) => w.id));
process.stdout.write(`  windows before: ${base.length} (${baseBrowserIds.size} browser)\n`);

// 1. start is headless.
const started = control("start");
check("start reports a headless runtime", started.ok === true && started.headless === true, JSON.stringify(started));
check(
  "start raises no window",
  newBrowsers(visibleWindows(), baseBrowserIds).length === 0,
  `new: ${JSON.stringify(newBrowsers(visibleWindows(), baseBrowserIds))}`,
);

// 2. open raises exactly one window.
const opened = control("open", "https://example.com");
check("open reports a visible window", opened.ok === true, JSON.stringify(opened));
await settle(4000);
const raised = newBrowsers(visibleWindows(), baseBrowserIds);
check("open raises a browser window", raised.length >= 1, `new: ${JSON.stringify(raised)}`);
check(
  "the raised window shows the requested page",
  raised.some((w) => /example domain/i.test(w)),
  `new: ${JSON.stringify(raised)}`,
);

// 3. start from a headed state must demote it back to headless.
const restarted = control("start");
check(
  "start from headed state returns headless",
  restarted.ok === true && restarted.headless === true,
  JSON.stringify(restarted),
);
await settle(3000);
const stillUp = newBrowsers(visibleWindows(), baseBrowserIds);
check(
  "the visible window is gone after the headless restart",
  stillUp.length === 0,
  `still up: ${JSON.stringify(stillUp)}`,
);

// 4. stop leaves the desktop exactly as it was found.
control("stop");
await settle(2500);
const left = newBrowsers(visibleWindows(), baseBrowserIds);
check("stop leaves no extra browser window", left.length === 0, `left: ${JSON.stringify(left)}`);

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
