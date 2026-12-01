import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openViewAt, requestViewSection } from "../client/view-section";
import { REGIONS } from "../shared/workspace-layout";

/**
 * "Open this workspace's view at a section" (invariant 196): one entry, `openViewAt`, that every caller uses (timeline
 * items, the daily brief); the view scrolls the section's column to it and shows the named work tab.
 */
const src = (f: string) => readFile(join(import.meta.dirname, "..", f), "utf8");

test("openViewAt records the section, then opens the view", () => {
  const opened: string[] = [];
  openViewAt(id => opened.push(id), "w1", { section: "needs" });
  assert.deepEqual(opened, ["w1"]);
  // A view with no host opener (Home's pane) still takes the request.
  assert.doesNotThrow(() => openViewAt(undefined, "w2", { section: "work", tab: "activity" }));
  assert.doesNotThrow(() => requestViewSection("w3", { section: "questions" }));
});

test("the view honours every section: each region key is drawn through its section wrapper", async () => {
  const panel = await src("client/panel.tsx");
  assert.match(panel, /const \[target, targetDone\] = useViewSection\(w\.id\);/);
  assert.match(panel, /ONE_COLUMN\.map\(section\)/, "one column draws every card through the wrapper that reports its place");
  assert.match(panel, /keys\.map\(section\)/, "each wide column does too");
  assert.match(panel, /target\.section === "work" && target\.tab/, "the work card shows the named tab");
  const order = panel.slice(panel.indexOf("const ONE_COLUMN"), panel.indexOf("];", panel.indexOf("const ONE_COLUMN")));
  for (const key of Object.keys(REGIONS)) if (!["links", "history", "calm"].includes(key)) assert.ok(order.includes(`"${key}"`), `${key} is in the one-column order`);
});
