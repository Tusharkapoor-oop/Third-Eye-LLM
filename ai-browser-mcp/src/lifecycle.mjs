/**
 * Profile lifecycle: keeping the agent profile launchable.
 *
 * The Windows launcher asserts on teardown (`UV_HANDLE_CLOSING`, exit
 * `0xC0000409`). Sometimes that leaves a live Chrome behind while the launcher's
 * own state says nothing is running. The nexst launch then cannot start, because
 * the orphan still holds `profile\lockfile`, and it fails with:
 *
 *   EBUSY: resource busy or locked, unlink '...\ego-lite\profile\lockfile'
 *
 * `--status` is no help: it reports what the launcher last wrote, not what is
 * actually running. So the check here is physical — is a Chrome process still
 * attached to the profile? — and the remedy is to reap it and clear the lock.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PROFILE_DIR = join(
  process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
  "ego-lite",
  "profile",
);

export const PROFILE_LOCK = join(PROFILE_DIR, "lockfile");

/** Chrome processes still attached to the agent profile, by PID. */
export function profileBrowsers() {
  const ps = `
$profile = ${JSON.stringify(PROFILE_DIR)}
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$profile*" } |
  ForEach-Object { $_.ProcessId }
`;
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
    { encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  return (r.stdout || "")
    .split(/\r?\n/)
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** Kill anything attached to the profile. Returns how many were killed. */
export function reapProfileBrowsers() {
  const pids = profileBrowsers();
  let killed = 0;
  for (const pid of pids) {
    const r = spawnSync("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `try { Stop-Process -Id ${pid} -Force -ErrorAction Stop; 1 } catch { 0 }`,
    ], { encoding: "utf8", windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    if ((r.stdout || "").trim() === "1") killed += 1;
  }
  return killed;
}

/**
 * Make the profile launchable, without disturbing a browser that is genuinely
 * running.
 *
 * `statusRunning` is the caller's answer to "is the launcher's browser up?".
 * When it says yes, a live Chrome is expected and must be left alone. When it
 * says no but a Chrome is still attached, that Chrome is an orphan and is
 * reaped so the next launch can take the profile.
 *
 * Returns `{ reaped, clearedLock }`.
 */
export function ensureProfileFree(statusRunning) {
  let reaped = 0;
  if (!statusRunning) {
    reaped = reapProfileBrowsers();
    // Give the OS a moment to release handles after the kill.
    if (reaped) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
  }

  let clearedLock = false;
  if (existsSync(PROFILE_LOCK)) {
    try {
      rmSync(PROFILE_LOCK, { force: true });
      clearedLock = true;
    } catch {
      // Still held; the caller's wait loop will retry.
    }
  }
  return { reaped, clearedLock };
}
