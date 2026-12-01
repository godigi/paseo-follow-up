// Invariant 196's cost (fixed-regions): opening the workspace view and a question arriving cost what is on screen,
// never every list the workspace holds. Measured on a busy fictional workspace (36 PRs in three stacks, 42 questions,
// 16 tasks) with the real WorkspaceView: a Text drawn is a unit of render work, an RPC a read. Main before pass 2 (tab
// at 1440): open 504 texts, 1064 views, 7 reads (Activity's page read for a folded card too); a new question 305
// texts and 1 read (Activity again). Run `npx tsx tests/support/view-cost.ts` for the numbers.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { measure } from "./support/view-cost";

test("the workspace view's open and update cost stays within its budget", { timeout: 120_000 }, async () => {
  const root = join(import.meta.dirname, "..");
  const wide = await measure(root, "view-cost-test", 1440, "tab");
  console.log(`view cost, tab at 1440: ${JSON.stringify({ opened: wide.opened, asked: wide.asked })}`);
  assert.ok(wide.opened.texts <= 400, `opening drew ${wide.opened.texts} texts: only the tab on screen builds (WorkTabs)`);
  assert.ok(wide.opened.rpcs <= 6, `opening made ${wide.opened.rpcs} reads (${JSON.stringify(wide.rpcNames)})`);
  assert.equal(wide.rpcNames["follow.activity"] ?? 0, 0, "Activity reads its page only while its tab shows");
  assert.ok(wide.asked.texts <= 100, `a new question redrew ${wide.asked.texts} texts: the PR rows and links don't redraw for it`);
  assert.equal(wide.asked.rpcs, 0, "a new question reads nothing");
  assert.deepEqual(wide.typed, { texts: 0, views: 0, rpcs: 0 }, "typing in the reply box redraws nothing around it");
  const panel = await measure(root, "view-cost-test-panel", 440, "panel");
  assert.ok(panel.asked.texts <= 100, `the side panel redrew ${panel.asked.texts} texts for a new question`);
});
