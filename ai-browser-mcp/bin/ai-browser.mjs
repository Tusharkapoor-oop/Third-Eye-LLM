#!/usr/bin/env node
/**
 * ai-browser — the on-demand control surface for the agent browser.
 *
 * The MCP server (`ai-browser-mcp`) is how an agent drives the browser. This
 * script is how *you* drive it: start it, stop it, look at it, log into
 * something, check it is healthy. Nothing here is needed for the agent to work;
 * everything here exists so the browser is something you can reach whenever you
 * decide to, and can forget about when you don't.
 *
 *   ai-browser status      installed? running? headless? which Chrome?
 *   ai-browser doctor      full installation report
 *   ai-browser start       start the backing browser (no window)
 *   ai-browser stop        stop it and every tab it owns
 *   ai-browser open [url]  raise a visible window so you can watch or take over
 *   ai-browser spaces      open the task-space overview panel
 *   ai-browser login       import your real Chrome profile to inherit logins
 *   ai-browser prune       close task spaces that hold nothing but about:blank
 *   ai-browser env         print the environment the MCP server will use
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { browserEnv, cliCommand, config, requireCli } from "../src/config.mjs";
import { ensureProfileFree, reapProfileBrowsers } from "../src/lifecycle.mjs";

const [, , command = "status", ...rest] = process.argv;

/**
 * A bare host (`example.com`) reaches `--launch` as a path, because the desktop
 * launcher accepts file paths too and turns anything that is not http(s)/file
 * into a file:// URL. Normalise it here so `open example.com` opens the site and
 * not `file:///.../example.com`.
 */
function toUrl(arg) {
  if (!arg) return arg;
  if (/^(https?:\/\/|file:\/\/|about:)/i.test(arg)) return arg;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(arg)) return `https://${arg}`;
  return arg;
}

function run(args, extraEnv = {}) {
  requireCli();
  const { command: exe, prefix } = cliCommand();
  return spawnSync(exe, [...prefix, ...args], {
    env: { ...browserEnv(), ...extraEnv },
    encoding: "utf8",
    windowsHide: true,
    timeout: 300_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The raw `--status` JSON: running, pid, port, binary, headless. */
function rawStatus() {
  const r = run(["--status"]);
  try {
    return JSON.parse((r.stdout || "").trim());
  } catch {
    return { running: false };
  }
}

/**
 * Make a headed browser's main window actually visible.
 *
 * The engine spawns Chrome detached with `windowsHide: true`, which passes
 * SW_HIDE down the chain, so Chrome *creates* its window already hidden: the
 * process is headed, the window exists with the right title, and
 * `IsWindowVisible` reports false. Nothing upstream changes that without
 * altering how the engine spawns, so it is corrected here, after the launch.
 */
function revealWindow(pid) {
  if (!pid) return { shown: [], ok: false };
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "show-window.ps1");
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Target", String(pid)],
    { encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  const titles = (r.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return { ok: r.status === 0, shown: titles, detail: (r.stderr || "").trim() || null };
}

/**
 * Is the *real* Chrome open?
 *
 * The engine's own import guard only looks at the ego-lite browser. Your actual
 * Chrome profile is a live SQLite + LevelDB store; copying it while Chrome is
 * running yields a torn copy — half-written cookies and a `LOG`/`LOCK` pair that
 * blocks the new profile from opening. So the check has to be on Chrome itself.
 */
function chromeIsRunning() {
  // `Path` cannot distinguish them: ego-lite drives the *same* stock chrome.exe.
  // The only honest signal is the command line — a process running against the
  // ego-lite profile is this package's browser, not yours.
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "@(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" -ErrorAction SilentlyContinue | Where-Object { -not ($_.CommandLine -and $_.CommandLine -like '*ego-lite*') }).Count",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  const count = Number.parseInt((r.stdout || "").trim(), 10);
  return Number.isFinite(count) ? count : 0;
}

const CHROME_USER_DATA = join(
  process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
  "Google",
  "Chrome",
  "User Data",
);

/**
 * Wait until the previous Chrome has fully exited and released its profile lock.
 *
 * `--open` stops the headless browser and relaunches immediately; on Windows the
 * dying process still holds `profile\lockfile` for a moment and the relaunch
 * fails with EBUSY. Waiting for the process to disappear — then clearing a lock
 * that a dead process left behind — is the difference between an `open` that
 * always works and one that works only when the machine is idle.
 */
function waitForProfileRelease(maxMs = 15_000) {
  const lock = join(
    process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
    "ego-lite",
    "profile",
    "lockfile",
  );
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const deadline = Date.now() + maxMs;

  while (Date.now() < deadline) {
    if (rawStatus().running) {
      sleep(200);
      continue;
    }
    // Browser is down. Give Chrome a beat, then clear a lock nobody owns.
    sleep(300);
    if (!existsSync(lock)) return true;
    try {
      rmSync(lock, { force: true });
    } catch {
      // Still held by a process that has not exited yet; loop and retry.
    }
    if (!existsSync(lock)) return true;
    sleep(200);
  }
  return !existsSync(lock);
}

/**
 * The Spaces daemon records its port in `%LOCALAPPDATA%\ego-lite\spaces-server.json`.
 * Reading it back is how a launcher finds a panel it did not start itself.
 */
function readPanelUrlFromState() {
  const candidates = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "ego-lite", "spaces-server.json"),
    join(homedir(), "AppData", "Local", "ego-lite", "spaces-server.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const state = JSON.parse(readFileSync(file, "utf8"));
      if (Number.isInteger(state.port) && state.port > 0) {
        return `http://127.0.0.1:${state.port}/`;
      }
    } catch {
      // Not there yet, or mid-write. Try the next candidate.
    }
  }
  return null;
}

function line(text) {
  process.stdout.write(`${text}\n`);
}

function passthrough(result) {
  const out = (result.stdout || "").trim();
  const err = (result.stderr || "").trim();
  if (out) line(out);
  if (err) process.stderr.write(`${err}\n`);
  return result.status ?? 1;
}

const USAGE = `ai-browser — control the background agent browser

  status    installation, runtime and headless state          (default)
  doctor    full installation report
  start     start the backing browser with no window
  stop      stop the backing browser
  open [url]  raise a visible window (watch or take over); optional URL to open
  spaces    open the task-space overview panel
  login     import your real Chrome profile to inherit logins
  prune     close empty task spaces
  env       print the environment the MCP server uses

Paths
  entry     ${config.cliPath ?? "(not found)"}
  state     %LOCALAPPDATA%\\ego-lite
  config    ${config.configPath}
`;

switch (command) {
  case "status": {
    const status = run(["--status"]);
    const out = (status.stdout || "").trim();
    let running = null;
    try {
      running = JSON.parse(out);
    } catch {
      running = null;
    }
    line(
      JSON.stringify(
        {
          entry: config.cliPath,
          headless: config.headless,
          allowMutation: config.allowMutation,
          showCursor: config.showCursor,
          running: running?.running ?? false,
          pid: running?.pid ?? null,
          port: running?.port ?? null,
          browser: running?.binary ?? null,
          profileDir: running?.profileDir ?? null,
          visibleWindow: running?.running ? !running?.headless : false,
        },
        null,
        2,
      ),
    );
    // --status exits 0 whether or not the browser is up; the JSON is the answer.
    process.exit(0);
  }

  case "doctor": {
    const d = run(["--doctor"]);
    passthrough(d);
    process.exit(d.status === 0 ? 0 : 1);
  }

  case "start": {
    // Starting must never show a window. Two things can betray that:
    //  - `--prewarm-spaces` launches a visible browser upstream, so it is not
    //    the primitive to use here;
    //  - a browser left headed by an earlier `open` keeps its mode, so `start`
    //    would silently inherit a visible window.
    const before = rawStatus();
    const demoting = before.running && before.headless === false;
    if (demoting) {
      process.stderr.write("a visible browser is running from an earlier `open`; restarting it headless\n");
      run(["--stop"]);
    }
    // A `stop` moments earlier, or a crashed launcher, can still hold
    // `profile\lockfile`. `--status` cannot see an orphan, so the check is
    // physical: reap only when no browser is meant to be running (or when one is
    // being replaced). A healthy running browser is left untouched.
    ensureProfileFree(before.running === true && !demoting);
    waitForProfileRelease();
    // A no-op script with EGO_LINUX_HEADLESS=1 launches headless Chrome and
    // leaves it up for the next agent call to reuse.
    const started = run(["nodejs", "-e", "console.log('backing browser ready')"]);
    const after = rawStatus();
    if (!after.running || after.headless === false) {
      process.stderr.write(`${(started.stderr || "").trim()}\n`);
      line(JSON.stringify({ ok: false, running: after.running ?? false, headless: after.headless ?? null }, null, 2));
      process.exit(1);
    }
    line(JSON.stringify({ ok: true, running: true, headless: true, pid: after.pid, port: after.port }, null, 2));
    process.exit(0);
    break;
  }

  case "stop": {
    const before = rawStatus();
    const stopped = run(["--stop"]);
    // `--stop` only stops what the launcher knows about. When the launcher
    // crashes (it asserts on teardown on Windows), it leaves a headless Chrome
    // orphaned on the profile: `--status` says nothing is running, but the
    // process still holds `profile\lockfile`, so every later start fails with
    // EBUSY. Reap anything still attached to the profile.
    const reaped = reapProfileBrowsers();
    waitForProfileRelease();
    const after = rawStatus();
    const ok = after.running !== true;
    if (!ok) process.stderr.write(`${(stopped.stderr || "").trim()}\n`);
    line(
      JSON.stringify(
        {
          ok,
          running: after.running ?? false,
          wasRunning: before.running ?? false,
          ...(reaped > 0 ? { reapedOrphans: reaped } : {}),
        },
        null,
        2,
      ),
    );
    process.exit(ok ? 0 : 1);
  }

  case "open": {
    // Deliberately overrides headless for this one call only. A headless browser
    // is traded for a visible one, because a headless process owns no window to
    // show. With a URL, the page opens in a tab of the shared window; without
    // one, a blank shared window.
    //
    // The upstream launcher asserts on teardown (`UV_HANDLE_CLOSING`, exit
    // 0xC0000409) *after* it has done its work, so the exit code is not the
    // answer. The browser actually running headed is.
    const url = toUrl(rest[0]);
    // `open` replaces whatever browser is running (a headless process owns no
    // window to show), so any live Chrome on the profile is deliberately
    // cleared first — not a healthy browser to protect.
    ensureProfileFree(false);
    waitForProfileRelease();
    const launched = run(url ? ["--launch", url] : ["--open"], { EGO_LINUX_HEADLESS: "0" });
    const after = rawStatus();
    const visible = Boolean(after.running) && after.headless === false;
    if (!visible) {
      process.stderr.write(`${(launched.stderr || "").trim()}\n`);
      line(JSON.stringify({ ok: false, running: after.running ?? false, headless: after.headless ?? null }, null, 2));
      process.exit(1);
    }
    // Chrome creates its window hidden (see revealWindow). Show it, then confirm.
    const revealed = revealWindow(after.pid);
    line(
      JSON.stringify(
        {
          ok: revealed.ok,
          ok_detail: "visible window raised",
          url: url ?? "about:blank",
          pid: after.pid,
          port: after.port,
          window: revealed.shown[0] ?? null,
          teardownWarning: launched.status === 0 ? null : `launcher exited ${launched.status} after completing`,
        },
        null,
        2,
      ),
    );
    process.exit(revealed.ok ? 0 : 1);
  }

  case "spaces": {
    // The panel is a tab, and a tab in a headless browser has no window to live
    // in. Worse, the detached daemon creates its panel tab in a window Windows
    // reports as not-visible, so serving the panel is not the same as showing it.
    // Order: get the daemon serving, read its port from the state file, then
    // raise the panel as an ordinary tab of a visible window.
    const before = rawStatus();
    if (before.running && before.headless) run(["--stop"]);

    const served = run(["--spaces"], { EGO_LINUX_HEADLESS: "0" });
    const panel =
      /Spaces panel: (\S+)/.exec(served.stderr || "")?.[1] ??
      readPanelUrlFromState();
    if (!panel) {
      process.stderr.write(`${(served.stderr || "").trim()}\n`);
      line(JSON.stringify({ ok: false, reason: "spaces daemon did not publish a panel URL" }, null, 2));
      process.exit(1);
    }

    waitForProfileRelease();
    const raised = run(["--launch", panel], { EGO_LINUX_HEADLESS: "0" });
    const after = rawStatus();
    const visible = Boolean(after.running) && after.headless === false;
    if (!visible) {
      process.stderr.write(`${(raised.stderr || "").trim()}\n`);
      line(JSON.stringify({ ok: false, running: after.running ?? false, headless: after.headless ?? null }, null, 2));
      process.exit(1);
    }
    const revealed = revealWindow(after.pid);
    line(
      JSON.stringify(
        {
          ok: revealed.ok,
          ok_detail: "task-space panel raised in a visible window",
          panel,
          pid: after.pid,
          window: revealed.shown[0] ?? null,
          teardownWarning: raised.status === 0 ? null : `launcher exited ${raised.status} after completing`,
        },
        null,
        2,
      ),
    );
    process.exit(revealed.ok ? 0 : 1);
  }

  case "login": {
    // Importing a live profile is corruption waiting to happen, so the order is
    // enforced here instead of left to memory. The engine's own guard only checks
    // its *own* browser, which is why a running Chrome slipped through before.
    const realChrome = chromeIsRunning();
    if (realChrome > 0) {
      line(
        JSON.stringify(
          {
            ok: false,
            reason: "Google Chrome is running; a live profile cannot be copied safely",
            chromeProcesses: realChrome,
            next: "Close every Chrome window (including background apps: Chrome menu > Exit, or right-click its tray icon > Quit), then run `ai-browser login` again.",
          },
          null,
          2,
        ),
      );
      process.exit(1);
    }

    if (!existsSync(CHROME_USER_DATA)) {
      line(
        JSON.stringify(
          {
            ok: false,
            reason: "no Chrome profile found",
            lookedIn: CHROME_USER_DATA,
          },
          null,
          2,
        ),
      );
      process.exit(1);
    }

    const stopped = run(["--stop"]);
    waitForProfileRelease();

    const imported = run(["--import-chrome-profile"]);
    const ok = imported.status === 0;
    if (!ok) process.stderr.write(`${(imported.stderr || "").trim()}\n`);

    line(
      JSON.stringify(
        {
          ok,
          importedFrom: join(CHROME_USER_DATA, "Default"),
          into: join(
            process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
            "ego-lite",
            "profile",
            "Default",
          ),
          detail: (imported.stderr || "").trim() || null,
          next: ok ? "Run `ai-browser open` and check the sites you care about." : null,
        },
        null,
        2,
      ),
    );
    process.exit(ok ? 0 : 1);
  }

  case "prune": {
    const pruned = run(["--prune-spaces"]);
    const out = (pruned.stdout || "").trim();
    const closed = /closed (\d+)/.exec(out)?.[1];
    const ok = pruned.status === 0;
    if (!ok) process.stderr.write(`${(pruned.stderr || "").trim()}\n`);
    line(
      JSON.stringify(
        {
          ok,
          closedSpaces: closed ? Number.parseInt(closed, 10) : 0,
          detail: out || null,
        },
        null,
        2,
      ),
    );
    process.exit(ok ? 0 : 1);
  }

  case "env": {
    const env = browserEnv();
    line(
      JSON.stringify(
        {
          AI_BROWSER_CLI: env.AI_BROWSER_CLI ?? config.cliPath,
          EGO_LINUX_HEADLESS: env.EGO_LINUX_HEADLESS ?? "(unset)",
          EGO_LINUX_CURSOR: env.EGO_LINUX_CURSOR ?? "(unset)",
          AI_BROWSER_ALLOW_MUTATION: env.AI_BROWSER_ALLOW_MUTATION ?? "(unset)",
          AI_BROWSER_TIMEOUT_MS: env.AI_BROWSER_TIMEOUT_MS ?? "(unset)",
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  case "help":
  case "--help":
  case "-h":
    process.stdout.write(USAGE);
    process.exit(0);
    break;

  default:
    process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
    process.exit(2);
}

// Unreachable, but a bare switch that falls through must not exit 0 silently.
process.exit(1);
