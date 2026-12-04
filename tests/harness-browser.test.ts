// harness-pages-run-plugins (AGENTS.md invariant 214). Paseo 0.19.0 asks once per host before the app runs a plugin's
// client code (#11717). 2026-12-03, the 0.19.0 harness check: every screenshot and every locator timed out behind the
// "Allow plugin in this app?" sheet, which nobody in a harness presses. Every harness browser starts from
// scripts/harness-browser.mjs, which turns on Paseo's own "Run plugins without asking" switch before the app loads.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, launchPersistentContext, PLUGIN_BYPASS_KEY, RUN_PLUGINS } from "../scripts/harness-browser.mjs";

type Script = { fn: unknown; arg: unknown };
const fakeContext = () => {
  const scripts: Script[] = [];
  let closed = false;
  const page = { handlers: new Map<string, () => void>(), once(event: string, fn: () => void) { this.handlers.set(event, fn); } };
  return {
    scripts, page, isClosed: () => closed,
    async addInitScript(fn: unknown, arg: unknown) { scripts.push({ fn, arg }); },
    async newPage() { return page; },
    async close() { closed = true; },
  };
};
const runsPlugins = (scripts: Script[]) => scripts.some(s => s.fn === RUN_PLUGINS && s.arg === PLUGIN_BYPASS_KEY);

test("the switch is Paseo's own bypass key, stored as JSON true", () => {
  // packages/app/src/plugins/execution-approval/storage.ts (0.19.0): PLUGIN_EXECUTION_BYPASS_STORAGE_KEY, z.boolean().
  assert.equal(PLUGIN_BYPASS_KEY, "@paseo:plugin-execution-approval-bypass");
  const store = new Map<string, string>();
  const g = globalThis as { localStorage?: unknown };
  const before = g.localStorage;
  g.localStorage = { setItem: (k: string, v: string) => store.set(k, v) };
  try { RUN_PLUGINS(PLUGIN_BYPASS_KEY); } finally { g.localStorage = before; }
  assert.equal(JSON.parse(store.get(PLUGIN_BYPASS_KEY)!), true);
});

test("a storage that throws never breaks the page", () => {
  const g = globalThis as { localStorage?: unknown };
  const before = g.localStorage;
  g.localStorage = { setItem: () => { throw new Error("denied"); } };
  try { assert.doesNotThrow(() => RUN_PLUGINS(PLUGIN_BYPASS_KEY)); } finally { g.localStorage = before; }
});

test("every context and page of a launched browser runs plugins", async () => {
  const contexts: ReturnType<typeof fakeContext>[] = [];
  const chromium = { launch: async () => ({ newContext: async () => { const c = fakeContext(); contexts.push(c); return c; }, newPage: async () => { throw new Error("the raw newPage skips the switch"); } }) };
  const browser = await launchBrowser(chromium, { headless: true });
  await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await browser.newPage({});
  assert.equal(contexts.length, 2);
  assert.ok(contexts.every(c => runsPlugins(c.scripts)));
  // playwright's browser.newPage owns its context: closing the page closes it.
  page.handlers.get("close")!();
  await new Promise(r => setImmediate(r));
  assert.equal(contexts[1]!.isClosed(), true);
});

test("a persistent context runs plugins", async () => {
  const c = fakeContext();
  const chromium = { launchPersistentContext: async () => c };
  assert.equal(await launchPersistentContext(chromium, "/tmp/profile", {}), c);
  assert.ok(runsPlugins(c.scripts));
});

test("no script launches Chromium itself", () => {
  const dir = "scripts";
  const own = /\b[\w.]*chromium\s*\.\s*(launch|launchPersistentContext)\s*\(/;
  const offenders = readdirSync(dir).filter(f => /\.(mjs|cjs|js|ts)$/.test(f) && f !== "harness-browser.mjs")
    .filter(f => own.test(readFileSync(join(dir, f), "utf8")));
  assert.deepEqual(offenders, [], "launch through scripts/harness-browser.mjs (launchBrowser, launchPersistentContext)");
});
