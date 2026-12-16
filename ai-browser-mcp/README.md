# ai-browser-mcp

A standalone, background-first browser for AI agents. It is how a model gets onto
the internet: it navigates, clicks, types, reads pages, extracts data, and takes
screenshots in a real Chromium — using the machine's own logins — without ever
putting a window in front of the person using the computer.

Nothing here replaces your existing MCP servers. `ai-browser` is registered
alongside them (in this setup: alongside `powerbi-authoring-local`).

```
C:\Users\ACER\tools\
├── agenticbrowser\        ego-browser engine (third-party, MIT)
│   └── package\ego-linux\bin\ego-browser.mjs
└── ai-browser-mcp\        this package (MCP server + control CLI)
    ├── bin\ai-browser-mcp.mjs    MCP server over stdio
    ├── bin\ai-browser.mjs        control CLI (human-facing)
    ├── src\                      tool definitions, programs, runner, config
    ├── test\                     6 suites, 46 checks
    └── tools\                    PowerShell window helpers
```

`test\` also holds two measurement harnesses that are not part of `npm test`:
`stability.mjs` (raw engine, 4 runs) and `tool-stability.mjs` (real MCP client,
N runs), plus `engine-latency.mjs` (how fast the engine answers at all).

## The two surfaces

| Surface | Who uses it | What it is |
|---|---|---|
| MCP server `ai-browser` | the model | 14 task-shaped tools; no JavaScript required |
| CLI `ai-browser` | you | start / stop / look at it / log in / check health |

Both drive the same behind-the-scenes browser, so the agent can work headless
while you inspect the result, or you can watch while it works.

## Add it to OpenCode

Already done in this setup. To reproduce on another machine, add to
`%USERPROFILE%\.config\opencode\opencode.json` under `mcp`:

```json
"ai-browser": {
  "type": "local",
  "command": ["node", "C:/Users/ACER/tools/ai-browser-mcp/bin/ai-browser-mcp.mjs"],
  "enabled": true,
  "timeout": 180000,
  "environment": {
    "AI_BROWSER_HEADLESS": "1",
    "AI_BROWSER_ALLOW_MUTATION": "0",
    "AI_BROWSER_TIMEOUT_MS": "120000",
    "AI_BROWSER_CLI": "C:/Users/ACER/tools/agenticbrowser/package/ego-linux/bin/ego-browser.mjs"
  }
}
```

Verify with `opencode mcp list` — you want `✓ ai-browser connected` and your other
servers still `connected`.

The server itself needs no build step and no install step beyond `npm install`
(which only fetches the MCP SDK and zod, both already vendored here).

## Install the engine

```powershell
git clone https://github.com/opencue/agenticbrowser.git C:\Users\ACER\tools\agenticbrowser
cd C:\Users\ACER\tools\agenticbrowser
powershell -ExecutionPolicy Bypass -File .\skills\ego-browser\scripts\install-windows.ps1
```

That installs shims to `%LOCALAPPDATA%\Programs\ego-lite\bin` and puts them on
PATH, and it finds your stock Chrome. Verify:

```powershell
node C:\Users\ACER\tools\ai-browser-mcp\bin\ai-browser.mjs doctor
```

## The 14 tools

| Tool | Purpose |
|---|---|
| `browser_open` | navigate the goal's page; returns title + semantic snapshot |
| `browser_snapshot` | read the page as a semantic tree with `@N` refs |
| `browser_click` | click a ref, locator, CSS selector, or text |
| `browser_type` | fill a field, optionally submit |
| `browser_press` | send one key or chord |
| `browser_extract` | run an expression in the page, return JSON rows |
| `browser_screenshot` | write a PNG to disk |
| `browser_tabs` | list / open / close tabs in the space |
| `browser_spaces` | list task spaces |
| `browser_handoff` | ask the person to act (login, captcha, payment) |
| `browser_finish` | close the space, optionally keeping pages open |
| `browser_run` | escape hatch: run a full ego-browser program |
| `browser_status` | installed? running? headless? which Chrome? |
| `browser_open_window` | raise a visible window on demand, optionally at a URL |

Every call takes `space` — a name for the goal. Reuse the same name across turns
and the page, its tabs and its cookies survive between calls.

## Control CLI

Every command prints JSON.

```powershell
$ai = "C:\Users\ACER\tools\ai-browser-mcp\bin\ai-browser.mjs"

node $ai status            # installed, running, headless, pid, port
node $ai doctor            # full installation report
node $ai start             # headless, no window (demotes a headed browser)
node $ai stop              # stop it and every tab it owns
node $ai open example.com  # raise a visible window at a page
node $ai open              # raise a visible window, blank
node $ai spaces            # task-space overview panel
node $ai login             # import your real Chrome profile (refuses if Chrome is open)
node $ai prune             # close spaces holding only about:blank
node $ai env               # the environment the MCP server will use
```

## What "background" and "opt-in" mean here, measured

```powershell
cd C:\Users\ACER\tools\ai-browser-mcp
npm test
```

Six suites, 46 checks. The two that matter:

- `test/background.mjs` enumerates every visible top-level window on the desktop,
  drives a real navigation + click + extract through MCP, enumerates again, and
  asserts the diff is **empty**. A headless Chromium owns no window.
- `test/windows.mjs` asserts the opt-in half: `start` shows nothing, `open`
  raises exactly one window showing the requested page, `start` from a headed
  state demotes it back to headless, `stop` clears it.

`test/weblens-probe.mjs` is the sixth: it boots WebLens' own MCP server over
stdio and proves its 11 `browser_*` tools navigate and read a live page without
raising a window either.

Measured result on this machine: 7 windows before, 7 after, 0 new.

## Three Windows defects this package corrects

All were found by measuring, not by reading docs.

1. **The engine's launcher exit code is not evidence.** `ego-browser --launch` and
   `--open` assert during teardown on Windows:

   ```
   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 94
   ```

   exit `3221226505` (`0xC0000409`) — *after* the window has been raised. So the
   exit code is treated as a warning and the reported browser state is the answer.

2. **Chrome creates its window hidden.** The engine spawns Chrome detached with
   `windowsHide: true`, which passes `STARTF_USESHOWWINDOW`/`SW_HIDE` down the
   chain. Chrome is headed, owns a window with the right title, and
   `IsWindowVisible` still reports `false` — so `--open` "succeeds" with nothing on
   screen. `tools/show-window.ps1` calls `ShowWindow(SW_RESTORE)` +
   `ShowWindow(SW_SHOW)` + `SetForegroundWindow` on the process's own top-level
   frame; both `open` and `browser_open_window` run it and do not report success
   unless a window was actually shown.

A third, smaller one: `--launch example.com` reaches the launcher as a *path*
(the desktop entry accepts files too), so it opens `file:///.../example.com`. Both
surfaces upgrade a bare host to `https://` first.

And a third that the first one causes: **a crashed launcher strands the profile.**
When the launcher asserts on teardown it can leave a headless Chrome alive with no
parent. `--status` reports `running: false` (it only echoes what the launcher last
wrote), yet that Chrome still holds `profile\lockfile`, so every later launch dies
with:

```
Error: EBUSY: resource busy or locked, unlink '...\ego-lite\profile\lockfile'
```

This does not heal by itself — retrying fails forever. `src/lifecycle.mjs` checks
physically (is a Chrome process attached to the profile?) and reaps the orphan, then
clears the lock. It runs from `stop`/`start`/`open` and between MCP retries, and
only when the launcher reports nothing running, so a healthy browser is never killed
mid-task.

## Stability, measured

Two intermittent failures were chased to ground rather than papered over. Both had
a concrete cause:

- **A click that navigates** (`test/interaction.mjs` "browser_click submits the form")
  failed about 1 in 9 runs: the snapshot was taken before the submitted form's new
  document painted. `buildClick` now waits for `domcontentloaded` (bounded at 3 s,
  best-effort) before reading. 8 consecutive runs clean.
- **A `stop` that left the profile locked** was the orphan above. After the reaper
  was wired in: `stop` went 9 → 0 attached Chrome processes, `test/stability.mjs`
  4/4, `test/tool-stability.mjs` 6/6 (0 failures), and the full six-suite run 46/46.

`test/tool-stability.mjs` drives the real MCP client with a 200 s per-call ceiling
(`client.callTool(params, { timeout })` — the third positional argument is ignored
by this SDK). `runWithRetry` never extends a caller's budget: each attempt gets the
remaining time and the retry stops before the client's own timeout could fire.

## Logins

`ai-browser login` copies `%LOCALAPPDATA%\Google\Chrome\User Data\Default` into the
agent profile so sites you are already signed in to stay signed in.

It refuses to run while **your** Chrome is alive, because a live profile is a torn
copy: half-written cookie SQLite plus a `LOCK` that blocks the new profile. The
check counts real `chrome.exe` processes and excludes this package's own browser
(ego-lite profile), so the agent's own headless Chrome does not block the import —
only yours does. Verified refusing at 21 processes. Close every Chrome window —
including the tray icon — then run it.

The copy is verified after the fact: SQLite `integrity_check` on `Network\Cookies`,
`History`, `Login Data` and `Web Data`. A completed import on this machine reported
`ok` on all four; a torn copy would not.

## Configuration

Environment, or `%USERPROFILE%\.ai-browser\config.json`:

| Variable | Default | Meaning |
|---|---|---|
| `AI_BROWSER_CLI` | auto-detected | path to the ego-browser entry |
| `AI_BROWSER_HEADLESS` | `1` | `0` allows windows |
| `AI_BROWSER_ALLOW_MUTATION` | `0` | allow submit/buy/send without a per-call flag |
| `AI_BROWSER_TIMEOUT_MS` | `120000` | per-program ceiling |
| `AI_BROWSER_CURSOR` | `1` | draw the synthetic cursor |
| `AI_BROWSER_CONFIG` | `~/.ai-browser/config.json` | config file path |

## The WebLens repo (a second, independent browser surface)

`C:\Users\ACER\Downloads\Broswer for ai agnets` is WebLens. It ships its own
gated browser surface, and it is **live**, not off: its `.mcp.json` sets
`WEBLENS_BROWSER_AGENT_ENABLED: "true"` and launches
`python -m weblens.cli serve --profile full`, which registers 11 `browser_*` tools
on top of the 14 read-only research tools.

It works. Measured over the real MCP wire — 9 checks in
`test/weblens-probe.mjs` — with a live `example.com` navigation, page text read
back, and the desktop window list unchanged before and after. It is a second,
independent route to the internet, not a replacement for this package:

| | `ai-browser` (this package) | WebLens `browser_*` |
|---|---|---|
| Engine | ego-browser, drives stock Chrome over CDP | Playwright, its own Chromium |
| Model of work | 14 task-shaped tools, one goal per space | session → prepare → execute, with leases and action hashes |
| Your logins | imported Chrome profile | its own clean profile |
| Egress | direct | policy-checked egress proxy, domain allowlist |
| Best at | acting as you on sites you're signed in to | sandboxed, auditable, allowlisted browsing |

### One thing that is *not* interchangeable: the interpreter

WebLens' `.venv` runs **Python 3.14**, and subprocess creation from that
interpreter is blocked on this machine (`PermissionError` on writing anywhere,
`mkdtemp` hangs, `chromium.launch()` never returns). The system interpreter on
PATH — `C:\Users\ACER\AppData\Local\Programs\Python\Python313\python.exe`,
3.13.15 — runs Playwright fine, bundled Chromium **and** `channel="chrome"`.

So the launch command must be `python` from PATH (3.13), never the `.venv`
interpreter. WebLens' own `.mcp.json` already does the right thing; if you ever
run it by hand, do the same:

```powershell
cd "C:\Users\ACER\Downloads\Broswer for ai agnets"
$env:PYTHONPATH = "$PWD\weblens\src"
$env:WEBLENS_BROWSER_AGENT_ENABLED = "true"
python -m weblens.cli serve --profile full
```

Reproduce the measurement with `node test/weblens-probe.mjs` from this package.

## License

MIT. The engine (`ego-browser`) is third-party, MIT, its own copyright. This
package is the bridge and the control surface.
