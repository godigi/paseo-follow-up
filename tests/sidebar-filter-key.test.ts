import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createFilterStep, createSearchFocus, type FilterStepField, type FocusField } from "../shared/search-focus";
import { filterAgainLine, filterChipTitle, homeSearchChipTitle, searchShortcutHint } from "../shared/search-key";

/**
 * the-search-key-tries-the-sidebar-filter-first (2026-12-01, the developer chose it and asked: "This should be clear to
 * the user somehow though"). With Follow-up's sidebar view on screen the search key first puts the caret in its
 * "Filter workspaces"; pressed there again (or with no sidebar view) it opens Home's search, carrying the typed text.
 */
const root = join(import.meta.dirname, "..");

function page() {
  let caret: string | null = null;
  const filter = (name: string, query = "", visible = true): FilterStepField & { visible: boolean } => {
    const f = { name, visible, shown: () => f.visible, focused: () => caret === name, focus: () => { if (f.visible) caret = name; }, query: () => query };
    return f;
  };
  const home = (): FocusField & { typed: string[] } => {
    const h = { typed: [] as string[], shown: () => true, focused: () => caret === "home", focus: () => { caret = "home"; }, type: (t: string) => { h.typed.push(t); } };
    return h;
  };
  return { filter, home, caret: () => caret, blur: () => { caret = null; } };
}

test("first press: the sidebar filter on screen takes the caret, Home's search is not asked", () => {
  const p = page(); const step = createFilterStep();
  step.register(p.filter("sidebar"));
  assert.deepEqual(step.press(), { to: "filter" });
  assert.equal(p.caret(), "sidebar");
});

test("second press: Home's search, carrying the filter's text into it", () => {
  const p = page(); const step = createFilterStep(); const focus = createSearchFocus();
  step.register(p.filter("sidebar", " acme login "));
  step.press();
  const next = step.press();
  assert.deepEqual(next, { to: "home", carry: "acme login" });
  const home = p.home(); focus.register(home);
  focus.request(next.to === "home" ? next.carry : "");
  assert.equal(p.caret(), "home");
  assert.deepEqual(home.typed, ["acme login"], "the typed text lands in Home's search");
});

test("an empty filter carries nothing, so Home's own query stays", () => {
  const p = page(); const step = createFilterStep(); const focus = createSearchFocus();
  step.register(p.filter("sidebar"));
  step.press();
  const next = step.press();
  assert.deepEqual(next, { to: "home", carry: "" });
  const home = p.home(); focus.register(home); focus.request(next.to === "home" ? next.carry : "");
  assert.deepEqual(home.typed, []);
});

test("no sidebar view, a hidden one (sidebar collapsed), or one under a dialog: straight to Home's search", () => {
  const p = page();
  assert.deepEqual(createFilterStep().press(), { to: "home", carry: "" }, "none mounted");
  const hidden = createFilterStep(); hidden.register(p.filter("collapsed", "x", false));
  assert.deepEqual(hidden.press(), { to: "home", carry: "" });
  const covered = createFilterStep(); covered.register({ ...p.filter("covered", "x"), covered: () => true });
  assert.deepEqual(covered.press(), { to: "home", carry: "" });
  assert.equal(p.caret(), null, "no hidden or covered field took the caret");
});

test("an unmounted sidebar view no longer counts", () => {
  const p = page(); const step = createFilterStep();
  const off = step.register(p.filter("sidebar")); off();
  assert.deepEqual(step.press(), { to: "home", carry: "" });
});

test("the words name both steps with the chosen key, never ⌘K", () => {
  assert.equal(filterAgainLine("⌘⇧K"), "⌘⇧K again: search all of Home");
  assert.match(filterChipTitle("Ctrl+Shift+K"), /Ctrl\+Shift\+K.*filter.*again.*Home/);
  assert.match(homeSearchChipTitle("⌘⇧K", true), /sidebar.*filter.*then.*Home|filter.*again/i);
  assert.equal(homeSearchChipTitle("⌘⇧K", false), "⌘⇧K from anywhere · / on Home");
  assert.match(searchShortcutHint, /sidebar/i);
  assert.match(searchShortcutHint, /again|second/i);
  for (const s of [filterAgainLine("⌘⇧K"), filterChipTitle("⌘⇧K"), homeSearchChipTitle("⌘⇧K", true), searchShortcutHint]) assert.doesNotMatch(s, /⌘K(?!\w)/);
});

test("wired: the key asks the filter step first, the sidebar registers its filter and shows the hints on web desktop only", async () => {
  const key = await readFile(join(root, "client/search-key.ts"), "utf8");
  assert.match(key, /filter\??\.press\(\)/);
  const chrome = await readFile(join(root, "client/home-chrome.tsx"), "utf8");
  assert.match(chrome, /filterAgainLine\(/);
  assert.match(await readFile(join(root, "client/sidebar-view.tsx"), "utf8"), /<FilterAgainLine /);
  assert.match(chrome, /filterChipTitle\(/);
  assert.match(chrome, /useFilterStepField\(/);
  const display = await readFile(join(root, "client/display.tsx"), "utf8");
  assert.match(display, /searchShortcutHint/);
});
