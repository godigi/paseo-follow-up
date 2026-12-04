import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { badges, blocksOn, hiddenChips, lineBasis, lineFloor, lineWidth, LINE_FLOOR, LINE_KEEPS, railKeeps, wordSays, type Workstream } from "../shared/home";
import type { Headline, HeadlineKey } from "../shared/headline";
import { HEADLINE_KEYS } from "../shared/headline";
import { activity } from "../shared/activity";
import { OVERSEER_INVITE, overseerRowState } from "../shared/overseer";
import { pr, snapshot, workspace } from "./fixtures";

/**
 * Home rows say it once (polish audit P2-2, P2-11, P3-19, P3-20, 2026-11-29). Each test names the rule it pins.
 */
const src = (f: string) => readFile(join(import.meta.dirname, "..", f), "utf8");
const block = (s: string, start: string) => { const i = s.indexOf(start); assert.ok(i >= 0, `${start} not found`); return s.slice(i, s.indexOf("\n}", i)); };
const head = (key: HeadlineKey) => ({ key, label: key, line: "" }) as unknown as Headline;
const texts = (key: HeadlineKey | null, w = workspace(), items: Parameters<typeof badges>[0]["items"] = []) => badges({ headline: key ? head(key) : null, workspace: w, items }).map(b => b.text);

test("a-row-chip-says-what-the-word-does-not: no badge repeats the row's word", () => {
  // The audit's rows: Question beside "Asks you", Permission beside "Needs approval".
  for (const key of ["question", "decision", "permission", "error", "paused"] as const) assert.deepEqual(texts(key), [], key);
  const mergeItem = { kind: "merge" } as unknown as Parameters<typeof badges>[0]["items"][number];
  const reviewersItem = { kind: "reviewers" } as unknown as Parameters<typeof badges>[0]["items"][number];
  assert.deepEqual(texts("merge", workspace(), [mergeItem]), [], "a Merge row needs no Merge ready");
  assert.deepEqual(texts("reviewers", workspace(), [reviewersItem]), [], "an Add reviewers row needs no No reviewers");
  // A fact the word doesn't say stays: a Permission row whose PR is ready to merge.
  assert.deepEqual(texts("permission", workspace(), [mergeItem]), ["Merge ready"]);
  // "Merged … [Approved]" contradicted itself: a row whose word speaks for its PRs drops the review state.
  const approved = workspace({ prs: [pr({ snapshot: snapshot({ state: "OPEN", reviewDecision: "APPROVED" }) })] });
  for (const key of ["pr_merged", "pr_closed", "merge"] as const) assert.ok(!texts(key, approved).includes("Approved"), key);
  assert.deepEqual(texts("question", approved), ["Approved"], "beside an ask, Approved is news");
  assert.deepEqual(texts(null, approved), ["Approved"], "a Waiting row keeps it");
  // Every key: nothing the table says the word covers ever reaches the rail.
  for (const key of HEADLINE_KEYS) for (const b of texts(key, approved, [mergeItem, reviewersItem])) assert.ok(!wordSays(key, b), `${key} restates ${b}`);
});

test("the-line-wins-the-width: the line holds its own width (up to about 46 characters) before the chips", async () => {
  assert.equal(lineBasis("Working 1h"), 56, "a short line never takes room it doesn't use");
  assert.equal(lineBasis("x".repeat(200)), LINE_KEEPS);
  const row = block(await src("client/home-list.tsx"), "const Row = memo(");
  const desktop = row.slice(row.indexOf("</View> : <View style={{ flex: 1"));
  const line = desktop.slice(desktop.indexOf("the-line-wins-the-width"), desktop.indexOf("<ChipRail"));
  assert.match(line, /flexGrow: 1000, flexShrink: 100000, flexBasis: lineBasis\(lineText\(s, hit\)\), maxWidth: lineWidth\(lineText\(s, hit\)\), minWidth: Platform.OS === "web" \? lineFloorCss\(lineText\(s, hit\), rowReserve\(/);
  assert.ok(lineWidth("x".repeat(200)) > LINE_KEEPS, "with room a long line grows past what it keeps; only its own text caps it");
  const t = "2 repairs ready · auto-send is off here · ";
  assert.ok(lineWidth(t) <= (t.length + 1) * 5.6 + 1, "not wider than its text: room past it is the rail's second chip (r7, 1440)");
  assert.doesNotMatch(line, /\{\{ flex: 1\b/, "flex: 1 is a 0 basis: the chips keep their width and the line gets the rest");
  // The line shrinks first (down to its floor) so the rail's first chip stays whole; the time never shrinks.
  assert.match(block(await src("client/home-list.tsx"), "function ChipRail("), /flexShrink: 10000, flexBasis: railKeeps\(s\),/,
    "the rail starts at its first chip: an auto basis kept a wrapped-out chip's width blank beside a cut line (r6, 1280)");
});

test("the-rail-keeps-its-first-chip: the first chip takes its width from the line, down to a 160 px floor, whole or +N", () => {
  // 2026-11-29 r3 render: Billing retries' line became the whole question and its chip shrank to "#142+1", cutting "✗ 1".
  const pr = { label: "#142+1", tone: "danger" as const, checks: { text: "✗ 1", tone: "danger" as const, spoken: "1 PR with failed checks" }, url: null };
  const keep = railKeeps({ badges: [], pr });
  assert.ok(keep >= 2 + 12 + 11 + 4 + 6 * 5 + 4 + 3 * 5, `the chip's own width: ${keep}`);
  assert.equal(lineBasis("x".repeat(200)), LINE_KEEPS, "the line keeps its reserve first");
  assert.equal(lineFloor("x".repeat(200)), LINE_FLOOR, "and gives the first chip room down to its floor");
  assert.equal(LINE_FLOOR, 160, "the ask text is what people read: never a stub");
  assert.equal(lineFloor("Working 1h"), lineBasis("Working 1h"), "a short line's floor is its own width");
  assert.equal(railKeeps({ badges: [], pr: null }), 0, "no chips, the line keeps it all");
  assert.ok(railKeeps({ badges: [{ text: "x".repeat(60), tone: "danger" }], pr: null }) > 60 * 5, "whole: no cap that cuts it");
  // The rail's first chip is the one kept, in railChips' order: a failing PR chip goes before a red badge, a red badge
  // before a green PR chip.
  assert.equal(railKeeps({ badges: [{ text: "Conflict", tone: "danger" }], pr }), keep);
  const green = { ...pr, tone: "approved" as const, checks: { text: "✓", tone: "success" as const } };
  assert.equal(railKeeps({ badges: [{ text: "Conflict", tone: "danger" }], pr: green }), Math.ceil(12 + 8 * 5.1) + 8);
});

test("a-row-never-clips-a-chip: a chip that doesn't fit whole is not drawn and counts in \"+N\"", async () => {
  const W = 120;
  assert.deepEqual([...hiddenChips([{ x: 40, y: 0, width: 80 }, { x: 0, y: 24, width: 70 }], W)], [1], "a wrapped chip drops whole");
  assert.deepEqual([...hiddenChips([{ x: -30, y: 0, width: 150 }], W)], [0], "a lone chip wider than the rail drops, never a sliver ('C')");
  assert.deepEqual([...hiddenChips([{ x: 10, y: 0, width: 110 }, null], W)], [], "a chip that fits is drawn; unmeasured counts as shown");
  assert.equal(hiddenChips([{ x: 0, y: 30, width: 10 }], null).size, 0, "before the rail is measured, nothing is hidden");
  const rail = block(await src("client/home-list.tsx"), "function ChipRail(");
  assert.match(rail, /opacity: hidden\.has\(i\) \? 0 : 1/, "a hidden chip isn't drawn");
  assert.match(rail, /\+\{hidden\.size\}/, "the rail says how many");
});

test("the-blocking-bar-is-per-row: an inset bar per blocking row, one rule on every list", async () => {
  const s = await src("client/home-list.tsx");
  const row = block(s, "const Row = memo(");
  assert.match(row, /const blocking = blocksOn\(s\);/);
  assert.match(row, /\{blocking && <BlockingBar /);
  assert.doesNotMatch(row, /borderLeftColor: blocking/, "a border runs edge to edge, so two blocking rows read as one bracket");
  assert.doesNotMatch(block(s, "function OverseerRow("), /borderLeftColor: o\.state/);
  const bar = block(s, "function BlockingBar(");
  assert.match(bar, /position: "absolute", left: -2, top: inset, bottom: inset/);
  assert.match(row, /<BlockingBar color=\{[^}]+\} inset=\{touch \? 8 : 6\} \/>/, "inset on every width, so neighbours never touch");
  // The sidebar view draws Home's own HomeList, so the same rows wear it there.
  assert.match(await src("client/sidebar-view.tsx"), /<HomeList model=\{model\}/);
  const at = (group: Workstream["group"], tier: Workstream["tier"]) => blocksOn({ group, tier });
  assert.deepEqual([at("needs", 0), at("needs", 1), at("needs", 2), at("older", 0), at("later", null)], [true, false, false, false, false]);
});

test("the Overseer row has one subtitle while nothing happens, on every surface", async () => {
  assert.equal(overseerRowState({ enabled: true, agentId: null, error: null }, null)?.line, OVERSEER_INVITE);
  assert.equal(overseerRowState({ enabled: true, agentId: "ov", error: null }, null)?.line, OVERSEER_INVITE);
  const row = block(await src("client/home-list.tsx"), "function OverseerRow(");
  assert.match(row, /const line = marks\(o\.line, o\.ranges, c\);/, "no per-surface variant of the words");
});

test("one-group-head-case: the sidebar view's group heads are Home's small caps", async () => {
  const s = await src("client/home-list.tsx");
  const g = block(s, "function GroupHeader(");
  assert.match(g, /style=\{touch \? \{[^}]+\} : \{[^}]*textTransform: "uppercase" \}\}/, "every desktop list, dense or not");
  assert.match(block(s, "function SectionHeader("), /style=\{!touch \? \{/);
});

test("an-answer-in-flight-reads-as-a-state: 'Sending · Something else · \"…\"', no took", () => {
  const q = (delivery: string, choice = "other", words: string | null = "use a cron") => ({ id: "Q1", title: "Retry window", question: "How long?", options: [{ letter: "A", label: "An hour" }], recommend: "A", big: null, background: null, links: [], prKey: null, taskId: null, taskRevision: null,
    askedBy: "main-agent", askedAt: "2026-01-01T10:00:00Z", mode: "work-around", answer: { choice, words, at: "2026-01-01T10:18:00Z", by: "developer", delivery: { state: delivery, to: "main-agent", messageId: "x", at: "2026-01-01T10:18:00Z", reason: null } }, closed: null });
  const answered = (delivery: string) => activity(workspace({ questions: [q(delivery)] } as never)).find(r => r.key === "answered:Q1")!;
  const sending = answered("sending");
  assert.equal(sending.detail, 'Sending · Something else · "use a cron"');
  assert.equal(sending.took, null, "nothing took 18m: it's still on its way");
  for (const state of ["queued", "failed", "copied"]) {
    const r = answered(state);
    assert.doesNotMatch(r.detail!, /…|:/, state);
    assert.equal(r.took, null, state);
  }
  const sent = answered("sent");
  assert.equal(sent.detail, 'Answered: Something else · "use a cron"');
  assert.equal(sent.took, "18m");
});
