/**
 * Configuration for the ai-browser MCP bridge.
 *
 * Everything is overridable by environment so an OpenCode MCP entry can carry
 * the whole policy in its `environment` block. The defaults are chosen for the
 * stated requirement: the browser runs in the background and never puts a
 * window in front of the person using the machine.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const IS_WIN = process.platform === "win32";

/** Candidate locations for the ego-browser entry point, best first. */
function entryCandidates() {
  const out = [];
  if (process.env.AI_BROWSER_CLI) out.push(process.env.AI_BROWSER_CLI);
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    out.push(
      // Prefer the real ES module so no cmd.exe quoting is involved.
      join(homedir(), "tools", "agenticbrowser", "package", "ego-linux", "bin", "ego-browser.mjs"),
      join(local, "Programs", "ego-lite", "bin", "ego-browser.cmd"),
    );
  } else {
    out.push(
      join(homedir(), "tools", "agenticbrowser", "package", "ego-linux", "bin", "ego-browser.mjs"),
      join(homedir(), ".local", "bin", "ego-browser"),
    );
  }
  return out;
}

function firstExisting(paths) {
  for (const p of paths) {
    try {
      if (p && existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * A Windows `.cmd` shim is a thin wrapper around a node script. Reading it back
 * lets us skip cmd.exe entirely: the shim bakes an absolute `node "<cli>"`
 * invocation, and reusing the script path avoids every quoting hazard.
 */
function resolveFromCmdShim(cmdPath) {
  try {
    const body = readFileSync(cmdPath, "utf8");
    const match = body.match(/"([^"\r\n]+\.mjs)"/i);
    if (match && existsSync(match[1])) {
      return { entry: match[1], viaNode: true };
    }
  } catch {
    /* fall through to direct execution */
  }
  return { entry: cmdPath, viaNode: false };
}

function readJsonIfPresent(path) {
  try {
    if (path && existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* a malformed config must not take the server down */
  }
  return {};
}

function bool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function int(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

const CONFIG_PATH =
  process.env.AI_BROWSER_CONFIG || join(homedir(), ".ai-browser", "config.json");
const fileConfig = readJsonIfPresent(CONFIG_PATH);

const env = process.env;
const found = firstExisting(entryCandidates());

let resolved = { entry: found, viaNode: Boolean(found && /\.m?js$/i.test(found)) };
if (found && /\.cmd$/i.test(found)) {
  resolved = resolveFromCmdShim(found);
}

export const config = {
  /** Absolute path to the ego-browser entry: a .mjs module or a wrapper. */
  cliPath: resolved.entry,

  /** The JSON config file this process read, whether or not it exists. */
  configPath: CONFIG_PATH,

  /** True when the entry is a JS module that must be run through node. */
  viaNode: resolved.viaNode,

  /** Node binary used to run the entry. */
  nodePath: process.execPath,

  /**
   * Background-first. When true the backing browser starts with no window at
   * all; the person opens it deliberately with browser_open_window. This is the
   * "don't pop up" default.
   */
  headless: bool(env.AI_BROWSER_HEADLESS, undefined) ?? bool(fileConfig.headless, true),

  /** Hide the agent cursor overlay when running visible. */
  showCursor: bool(env.AI_BROWSER_CURSOR, fileConfig.showCursor ?? true),

  /** Per-call execution ceiling. */
  defaultTimeoutMs: int(env.AI_BROWSER_TIMEOUT_MS, fileConfig.timeoutMs ?? 120_000),
  maxTimeoutMs: 600_000,

  /** Captured output ceiling per call. */
  maxOutputBytes: int(env.AI_BROWSER_MAX_OUTPUT_BYTES, fileConfig.maxOutputBytes ?? 1_048_576),

  /** Default space name; the agent supplies the goal name per call. */
  defaultSpace: env.AI_BROWSER_SPACE || fileConfig.defaultSpace || "agent",

  /**
   * Whether tools that mutate remote state (submit/buy/send) are allowed
   * without an explicit per-call flag. Default off: the bridge refuses and
   * tells the caller to pass allow_mutation.
   */
  allowMutation: bool(env.AI_BROWSER_ALLOW_MUTATION, fileConfig.allowMutation ?? false),

  /** Extra environment passed to every spawned CLI process. */
  extraEnv: fileConfig.env && typeof fileConfig.env === "object" ? fileConfig.env : {},
};

/** Environment for a spawned ego-browser process. */
export function browserEnv() {
  const out = { ...process.env, ...config.extraEnv };
  if (config.headless) out.EGO_LINUX_HEADLESS = "1";
  if (!config.showCursor) out.EGO_LINUX_CURSOR = "0";
  return out;
}

/** Command and argv prefix for launching the CLI. */
export function cliCommand() {
  if (!config.cliPath) {
    throw new Error(
      "ego-browser not found. Install it with:\n" +
        "  git clone https://github.com/opencue/agenticbrowser.git\n" +
        "  cd agenticbrowser\n" +
        "  powershell -ExecutionPolicy Bypass -File .\\skills\\ego-browser\\scripts\\install-windows.ps1\n" +
        "or set AI_BROWSER_CLI to the ego-browser entry point.",
    );
  }
  if (config.viaNode) {
    return { command: config.nodePath, prefix: [config.cliPath] };
  }
  if (IS_WIN && /\.cmd$/i.test(config.cliPath)) {
    return { command: config.cliPath, prefix: [] };
  }
  if (IS_WIN && /\.exe$/i.test(config.cliPath)) {
    return { command: config.cliPath, prefix: [] };
  }
  return { command: config.cliPath, prefix: [] };
}

/** Fail fast with a useful message when the runtime is missing. */
export function requireCli() {
  cliCommand();
  return config.cliPath;
}
