/**
 * Program builders.
 *
 * The agent-facing tools are task-shaped (open a page, click, extract, submit a
 * form) rather than script-shaped, so a model does not have to write raw
 * ego-browser JavaScript. Each builder emits a complete program that:
 *
 *  1. resolves or creates the named TaskSpace;
 *  2. performs exactly one logical action;
 *  3. prints a single JSON object between sentinels.
 *
 * The sentinel envelope is what makes the result machine-readable without
 * parsing prose. `console.log` output from the page or the runtime is preserved
 * outside the envelope so a debugging agent still sees it.
 */

export const RESULT_START = "<<<AIB_RESULT";
export const RESULT_END = "AIB_RESULT>>>";

/**
 * Resolve the task space for a goal, creating it only when absent.
 *
 * Mirrors the skill's "Starting and ending a reply" contract so a space is
 * resumed across calls instead of being recreated, and a space the person has
 * taken over is not stolen back silently.
 */
function spacePrologue({ space, spaceId }) {
  const lookup = spaceId
    ? `(await listTaskSpaces()).find((s) => s.id === ${Number(spaceId)})`
    : `(await listTaskSpaces()).find((s) => s.name === ${JSON.stringify(space)})`;

  return `
const __entry = ${lookup};
let task;
if (!__entry) {
  task = await taskSpace(${JSON.stringify(space)});
} else if (__entry.ownership === "user") {
  task = await claimTaskSpace(__entry.id);
} else if (__entry.ownership === "agentDelegatedToUser") {
  task = await takeOverTaskSpace(__entry.id);
} else {
  task = await taskSpace(__entry.id);
}
`;
}

/** First managed page, adopting an unlabelled tab if the space was just claimed. */
const PAGE_PROLOGUE = `
let page = (await task.pages())[0];
if (!page) {
  const tabs = await task.tabs();
  if (!tabs.length) {
    page = await task.newPage();
  } else {
    page = await task.adopt(tabs[0].page);
  }
}
`;

/** Emit the structured result envelope. */
const EMIT = (payloadExpr) => `
console.log(${JSON.stringify(RESULT_START)} + JSON.stringify(${payloadExpr}) + ${JSON.stringify(RESULT_END)});
`;

const HEAD = `const __t0 = Date.now();\n`;

/**
 * Shared epilogue: report the space id back so the caller can resume without
 * having to guess, and keep the space open (finish is a separate, explicit
 * decision the agent makes).
 */
const TAIL = `
const __payload = { ...__result, spaceId: task.spaceId, spaceName: task.name, ownership: task.ownership, elapsedMs: Date.now() - __t0 };
${EMIT("__payload")}
`;

function snapshotExpr(maxChars = 6000) {
  return `await page.snapshot().then((s) => String(s).slice(0, ${maxChars}))`;
}

/** browser_open — navigate the goal's page to a URL. */
export function buildOpen({ space, spaceId, url, waitMs = 0, includeSnapshot = true }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `await page.goto(${JSON.stringify(url)}${waitMs ? `, { timeout: ${Number(waitMs)} }` : ""});`,
    `await page.waitForLoadState("domcontentloaded").catch(() => {});`,
    `const __result = { ok: true, action: "open", url: await page.url(), title: await page.title() };`,
    includeSnapshot ? `__result.snapshot = ${snapshotExpr()};` : "",
    TAIL,
  ].join("\n");
}

/** browser_snapshot — read the current page as a semantic tree. */
export function buildSnapshot({ space, spaceId, maxChars = 8000, fullPage = false }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `const __snap = await page.snapshot(${fullPage ? '{ scope: "full_page" }' : "{}"});`,
    `const __text = String(__snap);`,
    `const __result = { ok: true, action: "snapshot", url: await page.url(), title: await page.title(), truncated: __text.length > ${Number(maxChars)}, snapshot: __text.slice(0, ${Number(maxChars)}) };`,
    TAIL,
  ].join("\n");
}

/** browser_click — click a ref, locator, or text target. */
export function buildClick({ space, spaceId, target, waitMs = 0, includeSnapshot = true }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `const __receipt = await page.click(${JSON.stringify(target)}, { timeout: ${Number(waitMs) || 15000} });`,
    // A click can navigate (a form submit, a link) and the new document may
    // still be painting when the snapshot is taken, producing a snapshot of the
    // *old* state — the failure looks like "the click did nothing". Give the
    // navigation a moment to settle before reading. Bounded and best-effort: a
    // click that does not navigate pays only what the timeout costs.
    `await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});`,
    `const __result = { ok: true, action: "click", target: ${JSON.stringify(target)}, url: await page.url(), title: await page.title() };`,
    `if (__receipt && __receipt.popups && __receipt.popups.length) __result.popups = __receipt.popups;`,
    `if (__receipt && __receipt.dialog) __result.dialog = __receipt.dialog;`,
    includeSnapshot ? `__result.snapshot = ${snapshotExpr()};` : "",
    TAIL,
  ].join("\n");
}

/** browser_type — fill a field, optionally pressing Enter. */
export function buildType({ space, spaceId, target, text, submit = false, includeSnapshot = true }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `await page.fill(${JSON.stringify(target)}, ${JSON.stringify(String(text))});`,
    submit
      ? `await page.press(${JSON.stringify(target)}, "Enter");\nawait page.waitForLoadState("domcontentloaded").catch(() => {});`
      : "",
    `const __result = { ok: true, action: "type", target: ${JSON.stringify(target)}, submitted: ${submit ? "true" : "false"}, url: await page.url(), title: await page.title() };`,
    includeSnapshot ? `__result.snapshot = ${snapshotExpr()};` : "",
    TAIL,
  ].join("\n");
}

/** browser_press — send one key or chord to the page. */
export function buildPress({ space, spaceId, key, target = "" }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    target
      ? `await page.press(${JSON.stringify(target)}, ${JSON.stringify(key)});`
      : `await page.keyboard.press(${JSON.stringify(key)});`,
    `const __result = { ok: true, action: "press", key: ${JSON.stringify(key)}, url: await page.url() };`,
    TAIL,
  ].join("\n");
}

/** browser_extract — bulk structured extraction with page.evaluate. */
export function buildExtract({ space, spaceId, expression, limit = 100 }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `const __rows = await page.evaluate((__limit) => { ${expression} }, ${Number(limit)});`,
    `const __result = { ok: true, action: "extract", url: await page.url(), title: await page.title(), rows: __rows };`,
    TAIL,
  ].join("\n");
}

/** browser_screenshot — capture a PNG to an absolute path. */
export function buildScreenshot({ space, spaceId, path, fullPage = false }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `const __path = await page.screenshot(${JSON.stringify({ path, fullPage })});`,
    `const __result = { ok: true, action: "screenshot", path: __path, url: await page.url() };`,
    TAIL,
  ].join("\n");
}

/** browser_tabs — list tabs in the space, optionally open or close one. */
export function buildTabs({ space, spaceId, action = "list", label = null, url = null }) {
  const op =
    action === "new" && url
      ? `const __p = await task.newPage();\nawait __p.goto(${JSON.stringify(url)});\nconst __opened = { label: __p.label, url: await __p.url() };`
      : action === "close" && label
        ? `await task.page(${JSON.stringify(label)}).close();\nconst __opened = { closed: ${JSON.stringify(label)} };`
        : `const __opened = null;`;

  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    op,
    `const __tabs = await task.tabs();`,
    `const __result = { ok: true, action: "tabs", opened: __opened, tabs: __tabs.map((t) => ({ label: t.label ?? null, title: t.title, url: t.url, active: t.active, openedBy: t.openedBy })) };`,
    TAIL,
  ].join("\n");
}

/** browser_handoff — give the page to the person for a login or captcha. */
export function buildHandoff({ space, spaceId, instruction }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    PAGE_PROLOGUE,
    `const __req = await task.requestUserAction({ instruction: ${JSON.stringify(instruction)} });`,
    `const __result = { ok: true, action: "handoff", instruction: ${JSON.stringify(instruction)}, request: __req ?? null, spaceId: task.spaceId };`,
    EMIT("__result"),
  ].join("\n");
}

/** browser_finish — close or keep the goal's space. */
export function buildFinish({ space, spaceId, keep = [] }) {
  return [
    HEAD,
    spacePrologue({ space, spaceId }),
    `await task.finish({ keep: ${JSON.stringify(keep)} });`,
    `const __result = { ok: true, action: "finish", spaceId: task.spaceId, kept: ${JSON.stringify(keep)} };`,
    EMIT("__result"),
  ].join("\n");
}

/** browser_spaces — list every task space. */
export function buildSpaces() {
  return [
    HEAD,
    `const __spaces = await listTaskSpaces();`,
    `const __result = { ok: true, action: "spaces", spaces: __spaces.map((s) => ({ id: s.id, name: s.name, ownership: s.ownership, tabs: (s.targetIds || []).length })) };`,
    EMIT("__result"),
  ].join("\n");
}

/** browser_run — escape hatch: run a caller-supplied program verbatim. */
export function buildRaw({ script }) {
  return script;
}
