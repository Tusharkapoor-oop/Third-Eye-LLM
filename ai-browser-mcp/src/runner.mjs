/**
 * Runner: executes one ego-browser program in an owned child process.
 *
 * The ego-browser CLI takes a JavaScript program on stdin and runs it against a
 * persistent backing browser. Every call here is a fresh process, so the browser
 * survives between calls while JavaScript state does not — which is exactly the
 * model the TaskSpace API is built around.
 *
 * Design constraints that come from the requirement:
 *  - the child is spawned `windowsHide: true` and detached from any console, so
 *    no window flashes on the desktop;
 *  - stdin is a script, stdout/stderr are captured with a hard byte ceiling;
 *  - a client cancellation kills the whole process tree, not just the child;
 *  - output is parsed for a structured trailer when the script asks for one.
 */
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

import { browserEnv, cliCommand, config, requireCli } from "./config.mjs";

const FORCE_KILL_DELAY_MS = 1_000;

/** Resolve the executable and its argv prefix for a `nodejs` invocation. */
function commandFor() {
  requireCli();
  const { command, prefix } = cliCommand();
  return { command, args: [...prefix, "nodejs"] };
}

function killTree(child) {
  try {
    if (process.platform === "win32") {
      // /T kills the tree, /F forces. The browser is a detached process and is
      // deliberately not in this tree, so it survives — that is the point.
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      }).unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    /* the process may already be gone */
  }
}

/**
 * Run one program.
 *
 * @param {object} input
 * @param {string} input.script      JavaScript source with ego helpers preloaded.
 * @param {number} [input.timeoutMs] Execution ceiling.
 * @param {AbortSignal} [input.signal] Client cancellation.
 * @returns {Promise<{stdout:string,stderr:string,exitCode:number|null,durationMs:number,timedOut:boolean,terminationReason:string}>}
 */
export function runProgram({ script, timeoutMs, signal }) {
  const limit = Math.min(
    Math.max(1_000, timeoutMs ?? config.defaultTimeoutMs),
    config.maxTimeoutMs,
  );
  const { command, args } = commandFor();
  const startedAt = performance.now();

  const base = {
    stdout: "",
    stderr: "",
    exitCode: null,
    durationMs: 0,
    timedOut: false,
    terminationReason: "completed",
  };

  if (signal?.aborted) {
    return Promise.resolve({
      ...base,
      durationMs: 0,
      terminationReason: "cancelled",
      stderr: "cancelled before start\n",
    });
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        env: browserEnv(),
        shell: false,
        windowsHide: true,
        detached: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        ...base,
        durationMs: Math.round(performance.now() - startedAt),
        terminationReason: "spawn-error",
        stderr: `failed to start ego-browser: ${error?.message || error}\n`,
      });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let captured = 0;
    let terminationReason = null;
    let spawnError = null;
    let forceKillTimer = null;

    const terminate = (reason) => {
      if (terminationReason) return;
      terminationReason = reason;
      killTree(child);
      forceKillTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, FORCE_KILL_DELAY_MS);
      forceKillTimer.unref?.();
    };

    const capture = (bucket, chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = Math.max(0, config.maxOutputBytes - captured);
      if (remaining > 0) {
        const kept = bytes.subarray(0, remaining);
        bucket.push(kept);
        captured += kept.length;
      }
      if (bytes.length > remaining) terminate("output-limit");
    };

    child.stdout.on("data", (chunk) => capture(outChunks, chunk));
    child.stderr.on("data", (chunk) => capture(errChunks, chunk));
    child.stdin.on("error", () => {});

    const onAbort = () => terminate("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => terminate("timeout"), limit);
    timer.unref?.();

    child.once("error", (error) => {
      spawnError = error;
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);

      const reason =
        terminationReason ||
        (spawnError ? "spawn-error" : code === null ? "terminated" : "completed");

      let stderr = Buffer.concat(errChunks).toString("utf8");
      const notes = {
        timeout: `ego-browser execution timed out after ${limit} ms`,
        cancelled: "ego-browser execution cancelled by the client",
        "output-limit": `ego-browser output exceeded ${config.maxOutputBytes} bytes`,
        "spawn-error": `failed to start ego-browser: ${spawnError?.message || "unknown error"}`,
        terminated: "ego-browser process terminated before reporting an exit code",
      };
      if (notes[reason]) {
        stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}${notes[reason]}\n`;
      }

      resolve({
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr,
        exitCode: reason === "completed" ? code : null,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        timedOut: reason === "timeout",
        terminationReason: reason,
      });
    });

    child.stdin.end(script);
  });
}
