import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TabShowing, watchShown } from "../shared/tab-showing";

/**
 * The side panel isn't a second copy of a tab on screen (invariant 135, Q198): while the workspace's Follow-up tab is
 * showing, the side panel's copy is one line; hidden behind another tab, or not known, the panel draws the full view.
 * Paseo 0.18.1 gives a panel no visibility signal, so the tab reports its own root's visibility (web only).
 */
const src = (f: string) => readFile(join(import.meta.dirname, "..", f), "utf8");

test("a workspace's tab shows only while one of its instances reports it shown; unknown is not shown", () => {
  const s = new TabShowing();
  const seen: string[] = [];
  const off = s.subscribe(() => seen.push(`${s.showing("ws-a")}`));
  assert.equal(s.showing("ws-a"), false, "nothing reported: the full view");
  const a = s.report("ws-a");
  assert.equal(s.showing("ws-a"), false, "mounted but not measured yet: still the full view");
  a.set(true);
  assert.equal(s.showing("ws-a"), true);
  assert.equal(s.showing("ws-b"), false, "per workspace");
  const b = s.report("ws-a"); b.set(false);
  assert.equal(s.showing("ws-a"), true, "any one shown instance counts");
  a.set(false);
  assert.equal(s.showing("ws-a"), false, "hidden behind another tab");
  a.set(true); a.dispose();
  assert.equal(s.showing("ws-a"), false, "an unmounted tab no longer counts");
  b.dispose(); off();
  assert.ok(seen.length >= 3, "listeners hear each change");
});

test("watchShown reads the tab's root: intersecting and laid out is shown, display:none is not, and it cleans up", () => {
  const io: { cb?: (entries: { isIntersecting: boolean }[]) => void } = {};
  const observed = (e: { isIntersecting: boolean }[]) => io.cb!(e);
  let disconnected = false;
  const listeners = new Map<string, () => void>();
  const el = { isConnected: true, offsetParent: {} as object | null };
  const env = {
    IntersectionObserver: class { constructor(cb: (e: { isIntersecting: boolean }[]) => void) { io.cb = cb; } observe() {} disconnect() { disconnected = true; } },
    document: { visibilityState: "visible", addEventListener: (k: string, f: () => void) => listeners.set(k, f), removeEventListener: (k: string) => listeners.delete(k) },
  };
  const states: boolean[] = [];
  const stop = watchShown(el, v => states.push(v), env as never);
  assert.ok(io.cb, "observes the root");
  observed([{ isIntersecting: true }]);
  el.offsetParent = null; observed([{ isIntersecting: false }]);
  el.offsetParent = {}; observed([{ isIntersecting: true }]);
  env.document.visibilityState = "hidden"; listeners.get("visibilitychange")!();
  assert.deepEqual(states, [true, false, true, false]);
  stop();
  assert.ok(disconnected, "the observer is disconnected on unmount");
  assert.equal(listeners.size, 0, "visibilitychange is removed on unmount");
  assert.equal(watchShown(el, () => {}, {} as never)(), undefined, "no IntersectionObserver (a phone): reports nothing");
});

test("the tab reports its root and the side panel shrinks only on desktop while the tab shows", async () => {
  const panel = await src("client/panel.tsx");
  assert.match(panel, /useReportTabShowing\(/, "the tab instance reports its root's visibility");
  assert.match(panel, /place === "panel" && !props\.layout\.compact && tabShowing/, "the side panel's copy shrinks only on desktop, only while the tab shows");
  assert.match(panel, /<ShowingInTab /, "the one-line copy");
});
