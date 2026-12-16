/**
 * Reading the desktop window list, for tests.
 *
 * Windows are keyed by **handle**, not by title. A title is a description, not an
 * identity: Windows Terminal retitles itself on every task, Chrome appends an
 * unread marker to a tab. Keying on `process|title` makes a retitle look exactly
 * like a new window, which produced fabricated failures in this very suite.
 *
 * "window" below is `{ id, process, title }`.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const LIST_WINDOWS = fileURLToPath(new URL("../tools/list-windows.ps1", import.meta.url));

/** Every visible top-level window on the desktop. */
export function visibleWindows() {
  const out = execFileSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", LIST_WINDOWS],
    { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
  );
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, process, ...rest] = line.split("|");
      return { id, process, title: rest.join("|") };
    });
}

/** Handles only — the stable half of the list. */
export function windowIds(windows) {
  return new Set(windows.map((w) => w.id));
}

/**
 * Windows present in `after` and absent from `before`, matched by handle, as
 * `{ id, process, title }` objects (so callers can filter and describe).
 */
export function newWindowObjects(before, after) {
  const seen = windowIds(before);
  return after.filter((w) => !seen.has(w.id));
}

export function describe(windows) {
  return windows.map((w) => `${w.process}|${w.title}`);
}

/** Windows present in `after` and absent from `before`, matched by handle. */
export function newWindows(before, after) {
  return describe(newWindowObjects(before, after));
}

/** Windows that matched one of `processes` (case-insensitive regex). */
export function withProcess(windows, pattern) {
  return windows.filter((w) => pattern.test(w.process));
}
