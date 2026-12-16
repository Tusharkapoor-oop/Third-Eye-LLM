/**
 * Parse the structured trailer a program builder emits.
 *
 * Programs print exactly one line of the form
 *   <<<AIB_RESULT{...}AIB_RESULT>>>
 * Anything else on stdout (page logs, runtime notices) is noise the caller may
 * still want, so it is kept separately rather than discarded.
 */
import { RESULT_END, RESULT_START } from "./programs.mjs";

export function parseResult(stdout) {
  const startIdx = stdout.indexOf(RESULT_START);
  const endIdx = stdout.lastIndexOf(RESULT_END);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { structured: null, logs: stdout.trim() };
  }

  const body = stdout.slice(startIdx + RESULT_START.length, endIdx);
  const logs = (stdout.slice(0, startIdx) + stdout.slice(endIdx + RESULT_END.length)).trim();

  let structured = null;
  try {
    structured = JSON.parse(body);
  } catch {
    structured = null;
  }
  return { structured, logs };
}
