/**
 * ai-browser-mcp — a background-first, opt-in standalone browser for AI agents.
 *
 * This server is a thin, structured MCP surface over the ego-browser runtime:
 * a real Chromium the agent drives through the Chrome DevTools Protocol in its
 * own task spaces, using the machine's real logins, without taking the window
 * away from the person using the computer.
 *
 * Tool set, chosen so a model never has to write JavaScript for ordinary work:
 *
 *   browser_open        navigate the goal's page
 *   browser_snapshot    read the page as a semantic tree
 *   browser_click       click a ref, locator, or text target
 *   browser_type        fill a field and optionally submit
 *   browser_press       send one key or chord
 *   browser_extract     bulk structured extraction
 *   browser_screenshot  capture a PNG
 *   browser_tabs        list / open / close tabs in the space
 *   browser_spaces      list task spaces
 *   browser_handoff     ask the person to act (login, captcha)
 *   browser_finish      close or keep the goal's space
 *   browser_run         escape hatch: run an ego-browser program verbatim
 *   browser_status      runtime and installation state
 *   browser_open_window give the person a visible window on demand
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { browserEnv, cliCommand, config, requireCli } from "./config.mjs";
import { parseResult } from "./envelope.mjs";
import { ensureProfileFree } from "./lifecycle.mjs";
import {
  buildClick,
  buildExtract,
  buildFinish,
  buildHandoff,
  buildOpen,
  buildPress,
  buildRaw,
  buildScreenshot,
  buildSnapshot,
  buildSpaces,
  buildTabs,
  buildType,
} from "./programs.mjs";
import { runProgram } from "./runner.mjs";

const SPACE = z
  .string()
  .min(1)
  .max(120)
  .describe("Goal-scoped task space name. Reuse the same name for every call about one goal.");

const SPACE_ID = z
  .number()
  .int()
  .positive()
  .optional()
  .describe("Numeric task space id from a previous call. Prefer this once you have it.");

function text(value) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

/** This file's directory, used to locate the bundled PowerShell helpers. */
const scriptDir = dirname(fileURLToPath(import.meta.url));

/**
 * Transient failures that retrying actually fixes.
 *
 * Measured, not guessed: under a 12-run loop this machine throws roughly one
 * failure in six, of two kinds.
 *
 *   - `net::ERR_NETWORK_IO_SUSPENDED` — Windows suspended the browser's network
 *     stack, usually while the machine slept or the profile was juggled.
 *   - `EBUSY ... profile\lockfile` — another launch hold the profile lock for a
 *     moment; the browser refuses to start until it clears.
 *
 * Both clear on their own within seconds. Retrying is the correct response and
 * the agent should not have to know that, so it is handled here.
 */
const TRANSIENT = /ERR_NETWORK_IO_SUSPENDED|EBUSY: resource busy or locked|ERR_CONNECTION_RESET|ERR_ABORTED/i;

const RETRY_DELAYS = [800, 2000];

/**
 * Is the launcher's browser up, according to its own state file?
 *
 * Read before a launch so the lifecycle guard knows whether a live Chrome is
 * expected or is an orphan left by a crashed launcher.
 */
function launcherRunning() {
  const { command, prefix } = cliCommand();
  const r = spawnSync(command, [...prefix, "--status"], {
    env: browserEnv(),
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  try {
    return JSON.parse((r.stdout || "").trim()).running === true;
  } catch {
    return false;
  }
}

/**
 * Clear a profile that a crashed launcher stranded.
 *
 * The usual transient failure is `EBUSY ... profile\lockfile`: a launcher that
 * asserted on teardown left a headless Chrome attached to the profile while its
 * own state file says nothing is running, so the next launch cannot take the
 * lock. That is not self-healing — retrying alone fails forever — so the lock is
 * cleared before the retry.
 *
 * It is deliberately *not* done before the first attempt. `--status` costs a few
 * seconds and the failure it repairs cannot occur on a profile that a live
 * browser already owns; paying that on every healthy call would be worse than the
 * rare retry. `ensureProfileFree` reaps only when the launcher reports nothing
 * running, so a browser in the middle of real work is never killed.
 */
function repairProfile() {
  ensureProfileFree(launcherRunning());
}

/**
 * Retry a transient failure, but never by spending more than the caller's own
 * ceiling.
 *
 * Each attempt gets the remaining budget rather than a fresh copy of it, so two
 * retries cannot silently turn a 120s tool into a 6-minute one and trip the MCP
 * client's own request timeout.
 */
async function runWithRetry(script, { timeoutMs, signal }) {
  const budget = timeoutMs ?? config.defaultTimeoutMs;
  const deadline = Date.now() + budget;
  let last = await runProgram({ script, timeoutMs: budget, signal });

  for (const delay of RETRY_DELAYS) {
    const output = `${last.stderr}\n${last.stdout}`;
    const remaining = deadline - Date.now();
    // Never retry a timeout, cancellation, or output cap: those are decisions,
    // not accidents, and repeating them wastes the caller's budget.
    if (last.terminationReason !== "completed" || !TRANSIENT.test(output)) break;
    if (remaining <= delay + 5_000) break;
    await new Promise((r) => setTimeout(r, delay));
    // A stranded profile is the one transient failure that retrying cannot cure,
    // so repair it between attempts rather than trusting the retry alone.
    repairProfile();
    last = await runProgram({ script, timeoutMs: deadline - Date.now(), signal });
  }
  return last;
}

/** Execute a built program, returning an MCP tool result. */
async function execute(script, { timeoutMs, signal, tool }) {
  const run = await runWithRetry(script, { timeoutMs, signal });
  const { structured, logs } = parseResult(run.stdout);

  // The structured envelope is authoritative. A program can complete its work
  // and still exit abnormally — the ego-browser CLI occasionally aborts while
  // tearing down libuv handles on Windows after the browser work is done. If the
  // envelope reports success and the run was not killed by a timeout, cancel or
  // output cap, the action succeeded and the exit code is only a warning.
  const workCompleted = run.terminationReason === "completed";
  const envelopeOk = structured !== null && structured.ok === true;

  if (workCompleted && envelopeOk) {
    const payload = { ...structured, durationMs: run.durationMs };
    if (logs) payload.logs = logs;
    if (run.exitCode !== 0) {
      payload.teardownWarning = `exit ${run.exitCode}: ${
        run.stderr.trim().split("\n").pop() || "abnormal process exit after the action completed"
      }`;
    }
    return { content: text(payload), structuredContent: payload };
  }

  const ok = workCompleted && run.exitCode === 0 && envelopeOk;

  if (ok) {
    const payload = { ...structured, durationMs: run.durationMs };
    if (logs) payload.logs = logs;
    return { content: text(payload), structuredContent: payload };
  }

  const detail = [
    `tool: ${tool}`,
    `reason: ${run.terminationReason}`,
    `exit: ${run.exitCode}`,
    run.stderr.trim() ? `stderr:\n${run.stderr.trim()}` : "",
    logs ? `logs:\n${logs}` : "",
    structured ? `result:\n${JSON.stringify(structured, null, 2)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    content: text(detail),
    structuredContent: {
      ok: false,
      tool,
      terminationReason: run.terminationReason,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      stderr: run.stderr,
      result: structured,
    },
    isError: true,
  };
}

/** Guard for actions that change remote state. */
function mutationAllowed(allowMutation) {
  return allowMutation || config.allowMutation;
}

export function createServer() {
  const server = new McpServer({
    name: "ai-browser",
    version: "1.0.0",
  });

  server.registerTool(
    "browser_open",
    {
      title: "Open URL",
      description:
        "Navigate the goal's page to a URL in the background agent browser. Returns the final URL, title and a semantic snapshot of the page.",
      inputSchema: z.object({
        url: z.string().url().describe("Absolute http(s) URL to open"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        include_snapshot: z.boolean().default(true).describe("Include a page snapshot in the result"),
        max_chars: z.number().int().min(500).max(20000).default(6000),
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ url, space, space_id, include_snapshot, max_chars, timeout_ms }, ctx) =>
      execute(
        buildOpen({ space, spaceId: space_id, url, includeSnapshot: include_snapshot }),
        { timeoutMs: timeout_ms, signal: ctx.mcpReq.signal, tool: "browser_open" },
      ),
  );

  server.registerTool(
    "browser_snapshot",
    {
      title: "Snapshot Page",
      description:
        "Read the current page as a semantic accessibility tree with refs you can click by. Use this instead of screenshots for ordinary pages.",
      inputSchema: z.object({
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        full_page: z.boolean().default(false).describe("Include content below the viewport"),
        max_chars: z.number().int().min(500).max(40000).default(8000),
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ space, space_id, full_page, max_chars, timeout_ms }, ctx) =>
      execute(buildSnapshot({ space, spaceId: space_id, maxChars: max_chars, fullPage: full_page }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_snapshot",
      }),
  );

  server.registerTool(
    "browser_click",
    {
      title: "Click",
      description:
        "Click an element. Accepts a snapshot ref such as @21, a loc= role/text/href locator, text=..., or a CSS selector.",
      inputSchema: z.object({
        target: z.string().min(1).describe("Ref, loc=, text=, xpath= or CSS selector"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        include_snapshot: z.boolean().default(true),
        allow_mutation: z
          .boolean()
          .default(false)
          .describe("Permit an action that changes remote state (submit, buy, send, delete)"),
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ target, space, space_id, include_snapshot, allow_mutation, timeout_ms }, ctx) => {
      if (!mutationAllowed(allow_mutation) && looksMutating(target)) {
        return {
          content: text(
            `Refusing to click "${target}": the target name suggests a state-changing action ` +
              `(submit/buy/send/delete). Re-run with allow_mutation: true to permit it.`,
          ),
          isError: true,
        };
      }
      return execute(buildClick({ space, spaceId: space_id, target, includeSnapshot: include_snapshot }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_click",
      });
    },
  );

  server.registerTool(
    "browser_type",
    {
      title: "Type Into Field",
      description: "Fill a field identified by ref, locator, or selector, optionally submitting with Enter.",
      inputSchema: z.object({
        target: z.string().min(1).describe("Ref, loc=, text=, xpath= or CSS selector"),
        text: z.string().describe("Text to enter"),
        submit: z.boolean().default(false).describe("Press Enter afterwards"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        include_snapshot: z.boolean().default(true),
        allow_mutation: z.boolean().default(false),
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ target, text: value, submit, space, space_id, include_snapshot, allow_mutation, timeout_ms }, ctx) => {
      if (submit && !mutationAllowed(allow_mutation)) {
        return {
          content: text(
            "Refusing to submit a form without allow_mutation: true. Fill it first, then pass " +
              "submit: true with allow_mutation: true when you mean to send it.",
          ),
          isError: true,
        };
      }
      return execute(
        buildType({ space, spaceId: space_id, target, text: value, submit, includeSnapshot: include_snapshot }),
        { timeoutMs: timeout_ms, signal: ctx.mcpReq.signal, tool: "browser_type" },
      );
    },
  );

  server.registerTool(
    "browser_press",
    {
      title: "Press Key",
      description: "Send one key or chord, for example Enter, Escape, ControlOrMeta+A.",
      inputSchema: z.object({
        key: z.string().min(1).describe("Playwright-style key name"),
        target: z.string().optional().describe("Optional element to press on"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ key, target, space, space_id, timeout_ms }, ctx) =>
      execute(buildPress({ space, spaceId: space_id, key, target: target ?? "" }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_press",
      }),
  );

  server.registerTool(
    "browser_extract",
    {
      title: "Extract Structured Data",
      description:
        "Run a browser-side expression over the current page and return the result as JSON. " +
        "The expression is a function body; `__limit` is in scope and it must return a JSON-serialisable value.",
      inputSchema: z.object({
        expression: z
          .string()
          .min(1)
          .describe(
            "Function body running in the page. Example: return [...document.querySelectorAll('h2')].slice(0,__limit).map(n=>n.textContent.trim());",
          ),
        limit: z.number().int().min(1).max(1000).default(100),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ expression, limit, space, space_id, timeout_ms }, ctx) =>
      execute(buildExtract({ space, spaceId: space_id, expression, limit }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_extract",
      }),
  );

  server.registerTool(
    "browser_screenshot",
    {
      title: "Screenshot",
      description: "Capture a PNG of the current page to an absolute path.",
      inputSchema: z.object({
        path: z.string().min(3).describe("Absolute output path, forward slashes on Windows"),
        full_page: z.boolean().default(false),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, full_page, space, space_id, timeout_ms }, ctx) =>
      execute(buildScreenshot({ space, spaceId: space_id, path, fullPage: full_page }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_screenshot",
      }),
  );

  server.registerTool(
    "browser_tabs",
    {
      title: "Manage Tabs",
      description: "List tabs in the goal's space, open a new one at a URL, or close one by label.",
      inputSchema: z.object({
        action: z.enum(["list", "new", "close"]).default("list"),
        url: z.string().url().optional().describe("Required when action=new"),
        label: z.string().optional().describe("Required when action=close, for example p2"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ action, url, label, space, space_id, timeout_ms }, ctx) => {
      if (action === "new" && !url) {
        return { content: text("action=new requires a url"), isError: true };
      }
      if (action === "close" && !label) {
        return { content: text("action=close requires a label"), isError: true };
      }
      return execute(buildTabs({ space, spaceId: space_id, action, url, label }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_tabs",
      });
    },
  );

  server.registerTool(
    "browser_spaces",
    {
      title: "List Task Spaces",
      description: "List every task space with its id, name, owner and tab count.",
      inputSchema: z.object({
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timeout_ms }, ctx) =>
      execute(buildSpaces(), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_spaces",
      }),
  );

  server.registerTool(
    "browser_handoff",
    {
      title: "Ask The Person To Act",
      description:
        "Hand the current page to the human for a login, CAPTCHA, 2FA or confirmation. " +
        "Ends your turn on this goal; resume with browser_open or browser_snapshot once they confirm.",
      inputSchema: z.object({
        instruction: z.string().min(3).max(500).describe("What the person should do in the browser"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ instruction, space, space_id, timeout_ms }, ctx) =>
      execute(buildHandoff({ space, spaceId: space_id, instruction }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_handoff",
      }),
  );

  server.registerTool(
    "browser_finish",
    {
      title: "Finish Goal",
      description: "Close the goal's task space, or keep specific pages open for the person.",
      inputSchema: z.object({
        keep: z.array(z.string()).default([]).describe("Page labels to leave open, for example [\"p2\"]"),
        space: SPACE.default("agent"),
        space_id: SPACE_ID,
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ keep, space, space_id, timeout_ms }, ctx) =>
      execute(buildFinish({ space, spaceId: space_id, keep }), {
        timeoutMs: timeout_ms,
        signal: ctx.mcpReq.signal,
        tool: "browser_finish",
      }),
  );

  server.registerTool(
    "browser_run",
    {
      title: "Run Raw ego-browser Program",
      description:
        "Escape hatch: run one complete ego-browser JavaScript program with all helpers preloaded. " +
        "Use the TaskSpace/Page API (const task = await taskSpace(name); const page = task.page('p1')).",
      inputSchema: z.object({
        script: z.string().min(1).max(1_000_000).describe("Complete ego-browser program"),
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ script, timeout_ms }, ctx) => {
      const run = await runWithRetry(script, { timeoutMs: timeout_ms, signal: ctx.mcpReq.signal });
      // Same teardown reality as the structured tools: the CLI can abort while
      // releasing libuv handles *after* the program has finished and printed
      // everything. A completed run that produced output succeeded; the exit
      // code is carried as a warning, not as a verdict.
      const completed = run.terminationReason === "completed";
      const produced = run.stdout.trim().length > 0;
      const ok = completed && (run.exitCode === 0 || produced);

      if (ok) {
        const payload = {
          ok: true,
          action: "run",
          output: run.stdout.trim() || null,
          durationMs: run.durationMs,
          ...(run.exitCode === 0
            ? {}
            : {
                teardownWarning: `exit ${run.exitCode}: ${
                  run.stderr.trim().split("\n").pop() ||
                  "abnormal process exit after the program completed"
                }`,
              }),
        };
        return { content: text(payload), structuredContent: payload };
      }

      const detail = [
        `reason: ${run.terminationReason}`,
        `exit: ${run.exitCode}`,
        run.stdout.trim() ? `stdout:\n${run.stdout.trim()}` : "",
        run.stderr.trim() ? `stderr:\n${run.stderr.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      return {
        content: text(detail),
        structuredContent: {
          ok: false,
          action: "run",
          terminationReason: run.terminationReason,
          exitCode: run.exitCode,
          durationMs: run.durationMs,
          stdout: run.stdout,
          stderr: run.stderr,
        },
        isError: true,
      };
    },
  );

  server.registerTool(
    "browser_status",
    {
      title: "Browser Status",
      description:
        "Report whether the runtime is installed, which browser it drives, whether it is running, and whether it is headless.",
      inputSchema: z.object({
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      let cli;
      try {
        cli = requireCli();
      } catch (error) {
        return {
          content: text(`${error.message}`),
          structuredContent: { ok: false, installed: false, headless: config.headless },
          isError: true,
        };
      }

      const { command, prefix } = cliCommand();
      const invoke = (flag) =>
        spawnSync(command, [...prefix, flag], {
          env: browserEnv(),
          encoding: "utf8",
          windowsHide: true,
          timeout: 60_000,
        });

      const doctor = invoke("--doctor");
      const status = invoke("--status");

      const payload = {
        ok: true,
        installed: true,
        cli,
        headless: config.headless,
        allowMutation: config.allowMutation,
        doctor: doctor.stdout?.trim() || doctor.stderr?.trim() || null,
        running: safeJson(status.stdout) ?? status.stdout?.trim() ?? null,
      };

      return { content: text(payload), structuredContent: payload };
    },
  );

  server.registerTool(
    "browser_open_window",
    {
      title: "Show Visible Browser Window",
      description:
        "Give the person a visible window on the agent browser so they can watch or take over. " +
        "This is the only tool that shows a window; every other tool runs in the background.",
      inputSchema: z.object({
        timeout_ms: z.number().int().min(1000).max(600000).optional(),
        url: z
          .string()
          .optional()
          .describe(
            "Page to open in the visible window. Omit for a blank shared window. A bare host such as example.com is upgraded to https.",
          ),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ timeout_ms, url }) => {
      requireCli();
      const { command, prefix } = cliCommand();
      const env = () => ({ ...browserEnv(), EGO_LINUX_HEADLESS: "0" });
      const limit = Math.min(timeout_ms ?? config.defaultTimeoutMs, 120_000);

      const launch = (args) =>
        spawnSync(command, [...prefix, ...args], {
          env: env(),
          encoding: "utf8",
          windowsHide: true,
          timeout: limit,
        });

      // A headless browser owns no window; `--launch`/`--open` trade it for a
      // visible one. Two Windows facts make the exit code useless as evidence:
      //   1. the launcher asserts on teardown (`UV_HANDLE_CLOSING`, exit
      //      0xC0000409) after the window already exists;
      //   2. Chrome is spawned detached with `windowsHide: true`, so it creates
      //      its window hidden — headed and invisible at the same time.
      // So: launch, confirm headed, then show the window explicitly.
      const target = normaliseUrl(url);
      const ran = launch(target ? ["--launch", target] : ["--open"]);
      const live = spawnSync(command, [...prefix, "--status"], {
        env: browserEnv(),
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
      });
      const running = safeJson(live.stdout) ?? {};
      const headed = Boolean(running.running) && running.headless === false;
      const revealed = headed ? revealWindow(running.pid) : { ok: false, shown: [] };

      const payload = {
        ok: Boolean(revealed.ok),
        action: "open_window",
        url: target ?? "about:blank",
        visible: Boolean(revealed.ok),
        headed,
        pid: running.pid ?? null,
        window: revealed.shown?.[0] ?? null,
        exitCode: ran.status,
        teardownWarning:
          ran.status === 0 ? null : `launcher exited ${ran.status} after completing`,
        stderr: revealed.ok ? null : (ran.stderr?.trim() || revealed.detail || null),
      };
      return {
        content: text(payload),
        structuredContent: payload,
        ...(payload.ok ? {} : { isError: true }),
      };
    },
  );

  return server;
}

const MUTATING_WORDS = [
  "buy",
  "purchase",
  "checkout",
  "pay",
  "order",
  "subscribe",
  "donate",
  "transfer",
  "send",
  "submit",
  "delete",
  "remove",
  "confirm",
  "publish",
  "post",
  "comment",
  "invite",
  "approve",
  "register",
  "book",
  "reserve",
  "apply",
  "upload",
];

function looksMutating(target) {
  const probe = String(target).toLowerCase();
  return MUTATING_WORDS.some((word) => probe.includes(word));
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * `--launch` treats anything that is not http(s)/file as a local path, so a bare
 * host would open `file:///.../example.com`. Upgrade it here.
 */
function normaliseUrl(url) {
  if (!url) return null;
  if (/^(https?:\/\/|file:\/\/|about:)/i.test(url)) return url;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(url)) return `https://${url}`;
  return url;
}

/**
 * Show the main window Chrome created hidden.
 *
 * The engine launches Chrome detached with `windowsHide: true`, which passes
 * SW_HIDE down the chain: the process is headed, the window exists with the
 * right title, and `IsWindowVisible` reports false. Fixing that at the source
 * would mean changing how the third-party engine spawns its browser, so the
 * window is shown explicitly after the fact.
 */
function revealWindow(pid) {
  if (!pid) return { ok: false, shown: [], detail: "no pid" };
  const script = join(scriptDir, "..", "tools", "show-window.ps1");
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-Target",
      String(pid),
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  const shown = (r.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return { ok: r.status === 0, shown, detail: (r.stderr || "").trim() || null };
}
