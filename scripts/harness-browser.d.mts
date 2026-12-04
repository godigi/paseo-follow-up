/** Types for scripts/harness-browser.mjs, for tests that import it. Playwright's own types aren't a dependency here. */
export const PLUGIN_BYPASS_KEY: string;
export const RUN_PLUGINS: (key: string) => void;
export function runPlugins<C extends { addInitScript(fn: unknown, arg?: unknown): Promise<unknown> }>(context: C): Promise<C>;
export function launchBrowser(chromium: { launch(options?: any): Promise<any> }, options?: any): Promise<any>;
export function launchPersistentContext(chromium: { launchPersistentContext(profile: string, options?: any): Promise<any> }, profile: string, options?: any): Promise<any>;
