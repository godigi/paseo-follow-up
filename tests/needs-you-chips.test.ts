import test from "node:test";
import assert from "node:assert/strict";
import { CHIP_CAP, chipSpoken, fitChips, rowChips, visibleChips, type FitOpts, type RowChip } from "../shared/row-chips";
import { PEEK_CLOSED, peekStep, questionOfPeek, questionPeekAllowed, questionPeekId } from "../shared/peek";

// Invariant 200 (needs-you-chips-read-before-you-pick): a question row's chips always end with Read, which opens the
// whole question card (the row's peek on desktop Home, the sheet on a phone and in the sidebar view), so every
// option's label and consequence is one step from the row before a pick.

const q = (id: string, letters: string, recommend: string | null = "A", extra: Record<string, unknown> = {}) =>
  ({ id, title: `${id} title`, options: [...letters].map(l => ({ letter: l, label: `Option ${l}` })), recommend, answer: null, closed: null, ...extra });
const label = (cs: readonly RowChip[]) => cs.map(c => c.kind === "pick" ? `${c.letter}${c.recommended ? "*" : ""}` : c.kind === "read" ? (c.hidden ? `read+${c.hidden}` : "read") : c.kind);

test("a question row offers its options, the recommended one marked, then Read", () => {
  const r = rowChips({ key: "question", agentId: "a1", workspaceId: "w1", questions: [q("Q1", "AB", "B")] });
  assert.deepEqual(r?.target, { kind: "question", workspaceId: "w1", questionId: "Q1", title: "Q1 title" });
  assert.deepEqual(label(r!.chips), ["A", "B*", "read"]);
});

test("a decision brief's chips are the question it points at, not the first open one", () => {
  const r = rowChips({ key: "decision", agentId: "a1", workspaceId: "w1", brief: { id: "b", kind: "decision", state: "open", questionIds: ["Q2"] }, questions: [q("Q1", "AB"), q("Q2", "ABC")] });
  assert.equal(r?.target.kind === "question" && r.target.questionId, "Q2");
});

test("an action card is Done and Read; a question with no options is Read alone (the card has its field)", () => {
  const done = rowChips({ key: "action", agentId: "a1", workspaceId: "w1", questions: [{ ...q("Q3", ""), options: [{ letter: "A", label: "Done" }], need: "action" }] });
  assert.deepEqual(label(done!.chips), ["done", "read"]);
  const free = rowChips({ key: "question", agentId: "a1", workspaceId: "w1", questions: [q("Q4", "", null)] });
  assert.deepEqual(label(free!.chips), ["read"]);
});

test("finished and review rows; other kinds draw no chip line", () => {
  assert.deepEqual(rowChips({ key: "finished", agentId: "a1", workspaceId: null, questions: [] })?.chips, [{ kind: "signoff" }]);
  assert.deepEqual(rowChips({ key: "review", agentId: "a1", workspaceId: "w", questions: [], pr: { label: "#170", url: "https://example.com/pr/170" } })?.chips,
    [{ kind: "openpr", label: "Open #170", url: "https://example.com/pr/170" }]);
  for (const key of ["permission", "error", "merge", "reviewers", "repairs"] as const) assert.equal(rowChips({ key, agentId: "a1", workspaceId: "w", questions: [q("Q1", "AB")] }), null, key);
});

test("answered or closed questions give no chips", () => {
  assert.equal(rowChips({ key: "question", agentId: "a1", workspaceId: "w1", questions: [q("Q1", "AB", "A", { answer: { choice: "A" } })] }), null);
});

test("before the line is measured: letter order up to the cap, the recommended one always shown, the rest counted on Read", () => {
  const six = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [q("Q1", "ABCDEF", "E")] })!.chips;
  assert.deepEqual(label(visibleChips(six, CHIP_CAP.wide)), ["A", "B", "C", "E*", "read+2"]);
  assert.deepEqual(label(visibleChips(six, CHIP_CAP.dense)), ["A", "E*", "read+4"]);
  const two = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [q("Q1", "AB")] })!.chips;
  assert.deepEqual(label(visibleChips(two, CHIP_CAP.dense)), ["A*", "B", "read"]);
});

/** A line's drawn width under fitChips: every chip at its max (Read at its own width), with the gaps. */
const drawn = (fit: ReturnType<typeof fitChips>, o: FitOpts) => fit.reduce((n, { chip, max }, i) => n + (i ? o.gap : 0) + (max ?? (chip.kind === "read" ? o.readPx + (chip.hidden ? o.readMorePx : 0) : 0)), 0);

test("fit: Read is always on the line, never pushed past its right edge (the 11-29 phone fold bug)", () => {
  const long = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q1", "AB", "B"), options: ["Thirty days, then purge everything including the audit logs", "Ninety days for audit logs and thirty for everything else"].map((label, i) => ({ letter: "AB"[i], label })) }] })!.chips;
  // Touch sizes at a 390 phone (about 300 px of line) down to a narrow sidebar.
  const touch: FitOpts = { charPx: 8.3, chrome: 49, recChrome: 77, gap: 10, maxLabel: 210, floorChars: 24, readPx: 66, readMorePx: 26 };
  for (const w of [240, 300, 340, 480, 700]) {
    const fit = fitChips(long, w, touch);
    assert.equal(fit.at(-1)?.chip.kind, "read", `${w}: Read ends the line`);
    assert.ok(fit.some(f => f.chip.kind === "pick" && f.chip.recommended), `${w}: the recommended option stays`);
    assert.ok(drawn(fit, touch) <= w + 0.5, `${w}: the line fits (${drawn(fit, touch)} px)`);
    const read = fit.at(-1)!.chip as Extract<RowChip, { kind: "read" }>;
    assert.equal(fit.filter(f => f.chip.kind === "pick").length + read.hidden, 2, `${w}: every option is shown or counted on Read`);
  }
});

test("fit: a shown option keeps 24 characters or its whole label; the rest fold onto Read", () => {
  const six = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q1", "ABCDEF", "E"), options: ["Recent activity", "Exact title match", "Most viewed this week", "Pinned by an admin", "Owner's team first", "Alphabetical"].map((label, i) => ({ letter: "ABCDEF"[i], label })) }] })!.chips;
  const o: FitOpts = { charPx: 7.7, chrome: 35, recChrome: 60, gap: 6, maxLabel: 168, floorChars: 24, readPx: 58, readMorePx: 22 };
  for (const w of [260, 400, 560, 900]) {
    const fit = fitChips(six, w, o);
    assert.ok(drawn(fit, o) <= w + 0.5, `${w}: fits`);
    for (const { chip, max } of fit) if (chip.kind === "pick" && !chip.recommended)
      assert.ok((max ?? 0) >= o.chrome + Math.min(chip.label.length, 24) * o.charPx - 1, `${w}: ${chip.letter} keeps 24 readable characters`);
  }
  assert.ok(fitChips(six, 900, o).filter(f => f.chip.kind === "pick").length >= 4);
});

test("Read's spoken name says what it opens and how many options are not on the row", () => {
  const t = { kind: "question" as const, workspaceId: "w", questionId: "Q1", title: "Locale fallback" };
  assert.equal(chipSpoken({ kind: "read", hidden: 0 }, t), "Read Q1 in full: Locale fallback");
  assert.equal(chipSpoken({ kind: "read", hidden: 2 }, t), "Read Q1 in full: Locale fallback. 2 more options there");
});

test("a question's peek id round-trips, and never reads as an agent's", () => {
  const id = questionPeekId("ws:acme-1", "Q12");
  assert.deepEqual(questionOfPeek(id), { workspaceId: "ws:acme-1", questionId: "Q12" });
  assert.equal(questionOfPeek("agent-1"), null);
});

test("Read pins the peek: open at once, and the pointer walking away keeps it until Esc or a click outside", () => {
  const id = questionPeekId("w", "Q1");
  let s = peekStep(PEEK_CLOSED, { type: "pin", id });
  assert.equal(s.open, id);
  s = peekStep(s, { type: "leave", t: 10 });
  s = peekStep(s, { type: "pointer", where: "away", t: 20 });
  s = peekStep(s, { type: "tick", t: 10_000 });
  assert.equal(s.open, id, "still open");
  assert.equal(peekStep(s, { type: "close" }).open, null);
  // Another row's rest takes over as with any peek (one at a time).
  s = peekStep(s, { type: "enter", id: "agent-2", t: 100 });
  assert.equal(peekStep(s, { type: "tick", t: 10_000 }).open, "agent-2");
});

test("fit on touch: options that fit whole on two lines all show (a phone row is not just Rec. and Read)", () => {
  const two = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q1", "AB", "A"), options: ["With the date", "Without the date"].map((label, i) => ({ letter: "AB"[i], label })) }] })!.chips;
  const touch: FitOpts = { charPx: 9.6, chrome: 46, recChrome: 85, gap: 10, maxLabel: 210, floorChars: 24, readPx: 82, readMorePx: 34, lines: 2 };
  for (const w of [300, 330]) {
    const fit = fitChips(two, w, touch);
    assert.deepEqual(label(fit.map(f => f.chip)), ["A*", "B", "read"], `${w}`);
    assert.ok(fit.every(f => f.max === null || f.max <= w), `${w}: no chip wider than the line`);
  }
  // Five long options don't fit whole on two lines: one line, as before, the rest counted on Read.
  const five = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q1", "ABCDE", "C"), options: [...Array(5)].map((_, i) => ({ letter: "ABCDE"[i], label: `A long option label number ${i} that keeps going` })) }] })!.chips;
  const fit = fitChips(five, 330, touch);
  assert.equal(fit.at(-1)?.chip.kind, "read");
  assert.ok(drawn(fit, touch) <= 330.5);
});

test("fit, wrapped: Read never sits alone on the second line; the last option moves down with it", () => {
  const two = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q1", "AB", "A"), options: ["With the date", "Without the date"].map((label, i) => ({ letter: "AB"[i], label })) }] })!.chips;
  const o: FitOpts = { charPx: 9.6, chrome: 46, recChrome: 85, gap: 10, maxLabel: 210, floorChars: 24, readPx: 82, readMorePx: 34, lines: 2 };
  const fit = fitChips(two, 330, o);
  assert.deepEqual(fit.map(f => f.brk ?? false), [false, true, false], "B starts line 2, Read follows it");
  // When everything fits on one line there is no break.
  assert.ok(fitChips(two, 600, o).every(f => !f.brk));
});

test("fit, wrapped: a wrapped line shows every label whole, never cut at the one-line cap", () => {
  const three = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q1", "ABC", "A"), options: ["Only network failures", "Retry card_declined once after an hour", "Retry every failure with the same backoff"].map((label, i) => ({ letter: "ABC"[i], label })) }] })!.chips;
  const o: FitOpts = { charPx: 7.7, chrome: 35, recChrome: 60, gap: 6, maxLabel: 168, floorChars: 24, readPx: 58, readMorePx: 22, lines: 2 };
  const fit = fitChips(three, 650, o);
  for (const { chip, max } of fit) if (chip.kind === "pick" && fit.some(f => f.brk))
    assert.ok((max ?? 0) >= (chip.recommended ? o.recChrome : o.chrome) + chip.label.length * o.charPx - 1, `${chip.letter} whole on a wrapped line`);
  assert.ok(fit.some(f => f.brk), "wraps at 650");
});

test("a question peek knows whether Read pinned it: only a pinned one may open over the list where it can't sit beside the row", () => {
  const id = questionPeekId("w", "Q1");
  assert.equal(peekStep(PEEK_CLOSED, { type: "pin", id }).pinned, true);
  let s = peekStep(PEEK_CLOSED, { type: "enter", id, t: 0 });
  s = peekStep(s, { type: "tick", t: 10_000 });
  assert.equal(s.open, id);
  assert.equal(s.pinned, false, "a rest opens it unpinned");
  assert.equal(questionPeekAllowed(s, { beside: false }), false, "no room beside: a rest never covers the rows below");
  assert.equal(questionPeekAllowed(s, { beside: true }), true);
  assert.equal(questionPeekAllowed(peekStep(PEEK_CLOSED, { type: "pin", id }), { beside: false }), true);
  assert.equal(questionPeekAllowed(peekStep(peekStep(PEEK_CLOSED, { type: "enter", id: "agent-1", t: 0 }), { type: "tick", t: 10_000 }), { beside: false }), true, "an agent's turn peek is not gated");
});

test("a phone pick's Undo is on its row: the window runs with no toast over the list, and Undo or Ctrl+Z still sends nothing", async t => {
  const { runUndoable, toastsNow, shownToasts, pushToast, hosts, dismissToast, undoShortcut } = await import("../client/toast-store");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  hosts.push(98);
  try {
    const sent: string[] = []; let undone = 0;
    const spec = { label: "Answer", run: async () => { sent.push("A"); }, success: null, inPlace: true };
    const id = runUndoable("Answering Q1 with A · Tonight", spec, () => { undone++; });
    assert.ok(id !== null && toastsNow().some(x => x.id === id), "the window is a toast in the store (Ctrl+Z finds it)");
    assert.equal(shownToasts().some(x => x.id === id), false, "but none is drawn over the row below");
    // Three visible toasts never push a held window out, and the held window never pushes a visible one out.
    const others = [pushToast("info", "one"), pushToast("info", "two"), pushToast("info", "three")];
    assert.deepEqual(shownToasts().map(x => x.message), ["one", "two", "three"]);
    assert.ok(toastsNow().some(x => x.id === id));
    for (const o of others) dismissToast(o);
    assert.equal(undoShortcut({ key: "z", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, target: null }, false), true);
    t.mock.timers.tick(6_100); await new Promise(r => setImmediate(r));
    assert.deepEqual(sent, [], "undone: nothing sent"); assert.equal(undone, 1);
    runUndoable("Answering Q1 with A · Tonight", spec, () => { undone++; });
    t.mock.timers.tick(6_100); await new Promise(r => setImmediate(r));
    assert.deepEqual(sent, ["A"], "left alone, it sends when the window ends");
  } finally { hosts.splice(hosts.indexOf(98), 1); for (const x of toastsNow()) dismissToast(x.id); t.mock.timers.reset(); }
});

test("a held row is its own Undo on every surface: a desktop pick or sign-off draws no toast over the list", { timeout: 120_000 }, async () => {
  const { createElement } = await import("react");
  const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { unmount(): void }; act: (f: () => Promise<void> | void) => Promise<void> };
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { bundleClient, newProbe } = await import("./support/view-probe");
  (globalThis as { __viewProbe?: unknown }).__viewProbe = newProbe();
  const m = await bundleClient(process.cwd(), "held-no-toast", `export { useRowChipActions } from "./client/row-chips"; export { toastsNow, shownToasts, dismissToast, hosts } from "./client/toast-store";`) as Record<string, (...a: never[]) => never>;
  const hosts = m.hosts as never as number[]; hosts.push(97);
  const chips = rowChips({ key: "question", agentId: null, workspaceId: "acme-1", questions: [q("Q1", "AB")] as never })!;
  const signoff = { kind: "signoff" } as RowChip;
  const agentRow = { key: "agent-1", workspaceId: "acme-2", chips: { ...chips, target: { kind: "agent", agentId: "agent-1" }, chips: [signoff] } };
  const inbox = { signOff: async () => undefined };
  let act1: ((s: unknown, c: RowChip) => void) | null = null;
  // One hook for Home, the sidebar view and the new view's tab, panel and phone: no surface flag to get wrong.
  const Probe = () => { act1 = (m.useRowChipActions as never as (i: unknown, o: () => void) => typeof act1)(inbox, () => undefined); return null; };
  let r: { unmount(): void } | null = null;
  await act(() => { r = create(createElement(Probe)); });
  try {
    await act(() => { act1!({ key: "question", workspaceId: "acme-1", chips }, chips.chips[0]!); act1!(agentRow, signoff); });
    const all = (m.toastsNow as never as () => { message: string }[])();
    assert.equal(all.length, 2, "both windows run (Ctrl+Z still finds them)");
    assert.deepEqual((m.shownToasts as never as () => unknown[])(), [], "and no Undo toast is drawn over the list");
  } finally { for (const x of (m.toastsNow as never as () => { id: number }[])()) (m.dismissToast as never as (id: number) => void)(x.id); hosts.splice(hosts.indexOf(97), 1); await act(() => r!.unmount()); }
});

test("the new view's index: a Needs-you question row offers Home's chips, one row per needsEntries entry, no second count", async () => {
  const { needsEntries, needsCount, needChips } = await import("../shared/view-r");
  const { needsYou } = await import("../shared/attention");
  const { workspace, clock } = await import("./fixtures");
  const { questionSchema } = await import("../shared/questions");
  const ask = (id: string, letters: string, recommend: string) => questionSchema.parse({ id, title: `${id} title`, question: `${id} in full`, recommend, askedBy: "main-agent", askedAt: new Date(clock - 60_000).toISOString(), mode: "stop",
    options: [...letters].map(letter => ({ letter, label: `Option ${letter}`, consequence: `What ${letter} costs` })) });
  const w = workspace({ prs: [], questions: [ask("Q1", "ABC", "B"), ask("Q2", "AB", "A")] });
  const entries = needsEntries(needsYou(w, clock), { permissions: 1, brief: true });
  const chips = entries.map(e => needChips(e, w));
  assert.deepEqual(chips.map(r => r ? label(r.chips) : null), [null, null, ["A", "B*", "C", "read"], ["A*", "B", "read"]], "permissions and the brief draw no chips; each question its own");
  assert.deepEqual(chips.map(r => r?.target.kind === "question" ? r.target.questionId : null), [null, null, "Q1", "Q2"]);
  const home = rowChips({ key: "question", agentId: null, workspaceId: w.id, questions: [w.questions[0]] as never });
  assert.deepEqual(chips[2], home, "the same chips Home's row offers for that question");
  assert.equal(needsCount(needsYou(w, clock), { permissions: 1, brief: true }), entries.length, "chips add no row and no count");
});

test("fit: a short label with a wide glyph shows whole (\"4%\" read \"4..\")", () => {
  // 2026-12-04 render: Q3's options "4%" and "6%" drew as "A 4.." and "B 6.." at 1440 and on a phone. Two characters at the
  // average glyph width (0.64 em) leave 1.28 em; "4%" needs about 1.6 em ("%" alone is about 0.9 em).
  const pct = rowChips({ key: "question", agentId: null, workspaceId: "w", questions: [{ ...q("Q3", "ABC", "A"), options: ["4%", "6%", "Learn it from a week of data first"].map((label, i) => ({ letter: "ABC"[i], label })) }] })!.chips;
  for (const size of [12, 13]) {
    const charPx = size * 0.64;
    const o: FitOpts = { charPx, chrome: 35, recChrome: 35 + 5 + size - 1, gap: 8, maxLabel: 24 * charPx, floorChars: 24, readPx: 18 + size + 5 + 4 * charPx, readMorePx: 3.5 * charPx, lines: 2 };
    for (const w of [240, 300, 340, 480]) {
      for (const { chip, max } of fitChips(pct, w, o)) {
        if (chip.kind !== "pick" || chip.label.length > 2) continue;
        const room = max! - (chip.recommended ? o.recChrome : o.chrome);
        assert.ok(room >= 1.6 * size, `${chip.label} at ${w} px, ${size} px type: ${room} px of label`);
      }
    }
  }
});
