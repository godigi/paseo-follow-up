// Invariant 200's cost (needs-you-chips-read-before-you-pick): Home with 20 question rows, measured with the real
// HomeList (tests/support/home-cost.ts). At 2026-12-03, wide: before (no chip line) 122 texts, 161 views, 0 reads.
// After, the first frame is 122/182/0: a line draws no chip until it is measured (it used to draw an invisible
// estimate, 226/264, then redraw it all, 100/60). Measured, the chips draw once: 100 texts, 40 views. Drawn again
// with the width known: 222/202 in one frame, nothing refits. Phone: 122/181 before; 122/202, then 98/59; again
// 220/241. Read on a five-option question draws its card in 30 texts and 0 reads (the list carries questions whole).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { measureHome } from "./support/home-cost";

test("Home's chips and Read cost no reads, and the row line stays bounded", { timeout: 120_000 }, async () => {
  const root = join(import.meta.dirname, "..");
  for (const layout of ["wide", "touch"] as const) {
    const m = await measureHome(root, `home-cost-test-${layout}`, layout);
    console.log(`home cost, ${layout}: ${JSON.stringify({ before: m.before, after: m.after, fit: m.fit, read: m.read, again: m.again, againFit: m.againFit })}`);
    assert.equal(m.rows, 20);
    assert.equal(m.after.rpcs, 0, `${layout}: drawing the chips reads nothing (${JSON.stringify(m.rpcNames)})`);
    // The first frame draws no chip until its line is measured (an estimate would be drawn invisible, then redrawn):
    // Home's first draw stays at main's texts, plus one view per row for the line it measures.
    assert.equal(m.after.texts, m.before.texts, `${layout}: the first frame draws no chip text before the line is measured`);
    // (+1: the question peek's host around the list.)
    assert.ok(m.after.views - m.before.views <= m.rows + 1, `${layout}: the chip lines added ${m.after.views - m.before.views} views for ${m.rows} rows`);
    assert.equal(m.fit.rpcs, 0, `${layout}: measuring the lines reads nothing`);
    assert.ok(m.fit.texts <= 5.5 * m.rows, `${layout}: the measured lines draw their chips once (${m.fit.texts} texts)`);
    // Settled, a line costs a few views (itself, the thumb's box, a phone's wrap point): a letter is a text, not a disc view.
    assert.ok(m.after.views - m.before.views + m.fit.views <= 4 * m.rows, `${layout}: chips settled at ${m.after.views - m.before.views + m.fit.views} views for ${m.rows} rows`);
    // Drawn again with the width known: the chips draw in the first frame and nothing refits.
    assert.ok(m.again.texts <= m.before.texts + 5.5 * m.rows, `${layout}: a remount draws ${m.again.texts} texts`);
    assert.equal(m.againFit.texts + m.againFit.views, 0, `${layout}: a remount's lines are already right (refit ${JSON.stringify(m.againFit)})`);
    assert.equal(m.read.rpcs, 0, `${layout}: Read opens the card from the list's own copy`);
    assert.ok(m.read.texts >= 20, `${layout}: Read drew the whole card (${m.read.texts} texts)`);
  }
});
