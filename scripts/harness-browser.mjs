// Every harness browser starts here (harness-pages-run-plugins, AGENTS.md invariant 214).
//
// Paseo 0.19.0 (#11717) asks once per host before the app runs a plugin's client code: an "Allow plugin in this app?"
// sheet over the whole page until someone presses Allow. A harness page has nobody to press it, so every render and
// every locator behind it timed out (2026-12-03: all 16 review shots on 0.19.0). The app reads one switch for this,
// General → "Run plugins without asking", kept in the page's storage under PLUGIN_BYPASS_KEY; every page a harness
// opens has it set before the app's first script runs. Older Paseo ignores the key.
//
// Use launchBrowser / launchPersistentContext instead of playwright's own; tests/harness-browser.test.ts fails on a
// script that launches Chromium itself.

export const PLUGIN_BYPASS_KEY = "@paseo:plugin-execution-approval-bypass";

/** Runs in the page before the app (addInitScript): plugins run without the approval prompt. */
export const RUN_PLUGINS = key => { try { localStorage.setItem(key, "true"); } catch {} };

/** Adds the approval switch to a context: its open pages on their next navigation, and every page after. */
export async function runPlugins(context) {
  await context.addInitScript(RUN_PLUGINS, PLUGIN_BYPASS_KEY);
  return context;
}

/**
 * `chromium.launch(options)` whose every context runs plugins: `newContext` adds the switch, and `newPage` (playwright's
 * one-page context) goes through it too, closing its context with the page as playwright's does.
 */
export async function launchBrowser(chromium, options) {
  const browser = await chromium.launch(options);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (contextOptions) => runPlugins(await newContext(contextOptions));
  browser.newPage = async (contextOptions) => {
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    page.once("close", () => { context.close().catch(() => {}); });
    return page;
  };
  return browser;
}

/** `chromium.launchPersistentContext(profile, options)` that runs plugins. */
export async function launchPersistentContext(chromium, profile, options) {
  return runPlugins(await chromium.launchPersistentContext(profile, options));
}
