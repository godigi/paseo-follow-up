// dispatches-run-on-the-real-clock (docs/testing.md). 2026-12-01: `screenshots.mjs --only new` failed every
// created/fail-worktree/fail-agent shot. The harness clock crawls (1 ms a real second); under it Paseo 0.15.4 took 3-6
// real minutes to make a worktree, and the agent after it started only when a later phase moved the clock, so each
// dispatch outlived DISPATCH_WAIT. A dispatch now runs inside `realSpeed`, which runs the clock at rate 1 until it settles.
// This scan fails on any wait for a dispatch (a `DISPATCH_WAIT` timeout) outside a `realSpeed` block, and on a
// /^Started/ text pattern, which the list's "Started from here" (or its parent) also satisfies.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../scripts/screenshots.mjs", import.meta.url), "utf8");

/** The [start, end) spans of every `realSpeed(async () => { … })` body, by brace matching. */
function realSpeedSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const m of text.matchAll(/realSpeed\(async \(\) => \{/g)) {
    let depth = 1, i = m.index! + m[0].length;
    for (; i < text.length && depth; i++) depth += text[i] === "{" ? 1 : text[i] === "}" ? -1 : 0;
    spans.push([m.index!, i]);
  }
  return spans;
}

test("dispatches-run-on-the-real-clock: every wait on a dispatch runs inside realSpeed", () => {
  const spans = realSpeedSpans(source);
  const waits = [...source.matchAll(/timeout: DISPATCH_WAIT/g)].map(m => m.index!);
  assert.ok(waits.length >= 3, "the created, worktree-failure and agent-failure waits are found");
  const outside = waits.filter(at => !spans.some(([a, b]) => at > a && at < b)).map(at => source.slice(0, at).split("\n").length);
  assert.deepEqual(outside, [], `a DISPATCH_WAIT outside realSpeed (lines ${outside.join(", ")}): the crawling clock stalls the dispatch`);
});

test("a wait for a started dispatch names its record, never a /^Started/ pattern", () => {
  // "Started from here" and its parent (text running on past the header) satisfy any /^Started …/ pattern, a lookahead
  // included, so the created check once ran while the dispatch was still starting.
  const loose = [...source.matchAll(/getByText\(\/\^\(?(Starting\|)?Started[^/]*\//g)].map(m => m[0]);
  assert.deepEqual(loose, []);
});
