// every-remove-is-instant (AGENTS.md invariant 202, amended 203: Undo and "Nobody's on it" too). 2026-12-02, the developer: "when removing custom panels, it takes a
// couple seconds instead of being instant". A shown card's ⋯ → Remove (with a confirm step first) and the Needs-you x
// waited for the request (follow.card-act / follow.dismiss) and then for the next feed push or refetch before the item
// left: two round trips over the relay, 1-3 s in the harness. Root cause: nothing on the client hid it; every surface
// drew the server's copy. Now the click puts it in client/pending-removals.ts and every surface reads its workspaces
// through one overlay (shared/optimistic-removals.ts), beside the answers in flight.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement as ce } from "react";
import { ISSUES, cardRemoval, settledIssues, settledRemovals, withPendingIssues, withPendingRemovals } from "../shared/optimistic-removals";
import { needsYou } from "../shared/attention";
import { dismissItem } from "../server/dismiss";
import { DEVELOPER } from "../shared/actor";
import { INVARIANTS } from "../shared/status-invariants";
import type { Workspace } from "../shared/model";
import { clock, pr, snapshot, workspace } from "./fixtures";
import { until } from "./support/until";
const createElement = (type: unknown, props: unknown, ...kids: unknown[]) => ce(type as never, props as never, ...(kids as never[]));

register("./support/native/hooks.mjs", import.meta.url);
const { create, act } = await import("react-test-renderer" as string) as { create: (el: unknown) => { unmount(): void }; act: (f: () => Promise<void> | void) => Promise<void> };
const removals = await import("../client/pending-removals");
const { runCardAction } = await import("../client/row-actions");
const toasts = await import("../client/toast-store");
const { useDismiss } = await import("../client/dismiss");
const { rpc } = await import("./support/native/plugin-client.mjs" as string) as { rpc: { reply: (name: string, input: unknown) => unknown } };
const { QueryClientProvider } = await import("@tanstack/react-query");
const { testQueryClient } = await import("./support/query-client");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Fictional: acme's checkout workspace shows two cards and has an approved PR to merge and an open question.
const iso = (t = clock) => new Date(t).toISOString();
const cards = [{ id: "perf", title: "Checkout API latency", updatedAt: iso(), by: "main-agent", keep: false }, { id: "queue", title: "Retry queue", updatedAt: iso(), by: "main-agent", keep: false }];
const question = { id: "Q1", title: "Missing keys", question: "What shows when a key is missing?", options: [{ letter: "A", label: "English" }, { letter: "B", label: "The key" }], recommend: null, big: null, background: null, links: [], prKey: null, taskId: null, taskRevision: null, askedBy: "main-agent", askedAt: iso(), mode: "work-around", closed: null, answer: null };
const make = (): Workspace => workspace({ shownCards: cards, prs: [pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) })], questions: [question as never] } as never);
const clear = () => removals.settleRemovals(Object.keys(removals.pendingRemovals()));

test("the overlay drops a removed card and nothing else; an empty overlay keeps the object", () => {
  const w = make();
  assert.equal(withPendingRemovals(w, {}), w);
  const out = withPendingRemovals(w, { [`${w.id}/${cardRemoval("perf")}`]: { at: clock } }, clock);
  assert.deepEqual(out.shownCards?.map(c => c.id), ["queue"]);
  assert.equal(out.prs, w.prs, "nothing else is copied");
  assert.deepEqual(settledRemovals(w, { [`${w.id}/${cardRemoval("perf")}`]: { at: clock } }), [], "the server still shows it");
  assert.deepEqual(settledRemovals(out, { [`${w.id}/${cardRemoval("perf")}`]: { at: clock } }), [`${w.id}/card:perf`], "a copy without it settles it");
});

test("a dismissed item reads exactly as the server will record it", () => {
  for (const kind of ["merge", "question"]) {
    const w = make();
    const item = needsYou(w, clock).find(i => i.kind === kind)!;
    assert.ok(item, `the fixture shows a ${kind} item`);
    const overlaid = withPendingRemovals(w, { [`${w.id}/${item.key}`]: { at: clock } }, clock);
    const server = structuredClone(w); dismissItem(server, item.key, DEVELOPER, clock);
    assert.deepEqual(needsYou(overlaid, clock).map(i => i.key), needsYou(server, clock).map(i => i.key), `${kind}: the overlay agrees with the server`);
    assert.deepEqual(settledRemovals(server, { [`${w.id}/${item.key}`]: { at: clock } }), [`${w.id}/${item.key}`], `${kind}: the server's copy settles it`);
  }
});

test("invariant: every-remove-is-instant holds on the fixture", () => {
  const inv = INVARIANTS.find(i => i.id === "every-remove-is-instant")!;
  assert.equal(inv.check(make() as never, clock), null);
});

test("a card's Remove hides it before the request returns; a refusal brings it back", async t => {
  t.after(clear);
  const w = make();
  let release!: (v: { message: string }) => void; let refuse!: (e: Error) => void;
  const act = () => new Promise<{ message: string }>((res, rej) => { release = res; refuse = rej; });
  const target = { workspaceId: w.id, id: "perf", title: "Checkout API latency", keep: false, act, openLarge: () => undefined };
  const done = runCardAction({ action: "card_remove" }, target);
  const view = () => withPendingRemovals(w, removals.pendingRemovals());
  assert.deepEqual(view().shownCards?.map(c => c.id), ["queue"], "gone on the click, with the request still out");
  release({ message: "Removed." }); assert.equal(await done, true);
  assert.deepEqual(view().shownCards?.map(c => c.id), ["queue"], "still gone after the reply, until the server's copy shows it");
  removals.settleRemovals(settledRemovals({ ...w, shownCards: [cards[1]] }, removals.pendingRemovals()));
  assert.deepEqual(removals.pendingRemovals(), {}, "settled by the server's copy");

  const again = runCardAction({ action: "card_remove" }, { ...target, id: "queue", title: "Retry queue" });
  assert.deepEqual(view().shownCards?.map(c => c.id), ["perf"]);
  refuse(new Error("Follow-up is restarting.")); assert.equal(await again, false);
  assert.deepEqual(view().shownCards?.map(c => c.id), ["perf", "queue"], "a refusal brings it back");
});

test("the Needs-you x hides the item before follow.dismiss returns; a refusal brings it back", async t => {
  t.after(clear);
  const w = make();
  const item = needsYou(w, clock).find(i => i.kind === "merge")!;
  let dismiss!: ReturnType<typeof useDismiss>;
  function Probe() { dismiss = useDismiss(); return null; }
  const reply = rpc.reply;
  let refuse!: (e: Error) => void;
  rpc.reply = () => new Promise((_, rej) => { refuse = rej; });
  t.after(() => { rpc.reply = reply; });
  let r!: { unmount(): void };
  await act(async () => { r = create(createElement(QueryClientProvider, { client: testQueryClient() }, createElement(Probe, {}))); });
  t.after(() => r.unmount());
  const shown = () => needsYou(withPendingRemovals(w, removals.pendingRemovals(), clock), clock).map(i => i.key);
  dismiss({ workspaceId: w.id, key: item.key });
  assert.ok(!shown().includes(item.key), "gone on the click, with the request still out");
  refuse(new Error("Follow-up is restarting."));
  await until(() => shown().includes(item.key), "a refusal brings it back");
});

// Amended (203): Undo waited for follow.card-act / follow.dismiss and the next push, and Home's "Nobody's on it" row
// waited for the worker's queue. Both now go through the same overlay.
const undoOf = (prefix: string) => toasts.toastsNow().findLast(t => t.message.startsWith(prefix))?.actions.find(a => a.label === "Undo");

test("a card's Undo puts it back in its place on the click; a refused Undo removes it again", async t => {
  t.after(clear);
  const w = make();
  const replies: { release: (v: { message: string }) => void; refuse: (e: Error) => void }[] = [];
  const act = () => new Promise<{ message: string }>((release, refuse) => { replies.push({ release, refuse }); });
  const target = { workspaceId: w.id, id: "perf", title: "Checkout API latency", keep: false, act, openLarge: () => undefined, shown: w.shownCards };
  const done = runCardAction({ action: "card_remove" }, target);
  replies.shift()!.release({ message: "Removed." }); assert.equal(await done, true);
  const server = { ...w, shownCards: [cards[1]!] };
  removals.settleRemovals(settledRemovals(server, removals.pendingRemovals()));
  const view = (copy: Workspace) => withPendingRemovals(copy, removals.pendingRemovals()).shownCards?.map(c => c.id);
  assert.deepEqual(view(server), ["queue"]);
  undoOf("Removed Checkout API latency")!.onPress();
  assert.deepEqual(view(server), ["perf", "queue"], "back in its place on the click, with the request still out");
  replies.shift()!.release({ message: "Back." });
  await until(() => removals.pendingRemovals()[`${w.id}/card:perf`]?.confirmed === true, "the reply confirms it");
  assert.deepEqual(settledRemovals(server, removals.pendingRemovals()), [], "a copy from before the Undo doesn't settle it");
  assert.deepEqual(view(server), ["perf", "queue"]);
  removals.settleRemovals(settledRemovals(w, removals.pendingRemovals()));
  assert.deepEqual(removals.pendingRemovals(), {}, "settled by the server's copy with it back");

  const again = runCardAction({ action: "card_remove" }, { ...target, id: "queue", title: "Retry queue" });
  replies.shift()!.release({ message: "Removed." }); assert.equal(await again, true);
  const server2 = { ...w, shownCards: [cards[0]!] };
  removals.settleRemovals(settledRemovals(server2, removals.pendingRemovals()));
  undoOf("Removed Retry queue")!.onPress();
  assert.deepEqual(view(server2), ["perf", "queue"]);
  replies.shift()!.refuse(new Error("Nothing to undo."));
  await until(() => view(server2)?.length === 1, "a refused Undo removes it again");
});

test("the Needs-you x's Undo brings the item back on the click; a refused Undo removes it again", async t => {
  t.after(clear);
  const w = make();
  const item = needsYou(w, clock).find(i => i.kind === "merge")!;
  let dismiss!: ReturnType<typeof useDismiss>;
  function Probe() { dismiss = useDismiss(); return null; }
  const reply = rpc.reply;
  let undoReply!: { release: (v: unknown) => void; refuse: (e: Error) => void };
  rpc.reply = (_name, input) => (input as { undo?: boolean }).undo ? new Promise((release, refuse) => { undoReply = { release, refuse }; }) : Promise.resolve({ name: "the merge" });
  toasts.hosts.push(1);
  t.after(() => { rpc.reply = reply; toasts.hosts.pop(); });
  let r!: { unmount(): void };
  await act(async () => { r = create(createElement(QueryClientProvider, { client: testQueryClient() }, createElement(Probe, {}))); });
  t.after(() => r.unmount());
  const server = structuredClone(w); dismissItem(server, item.key, DEVELOPER, clock);
  const shown = (copy: Workspace) => needsYou(withPendingRemovals(copy, removals.pendingRemovals(), clock), clock).map(i => i.key);
  for (const outcome of ["release", "refuse"] as const) {
    dismiss({ workspaceId: w.id, key: item.key });
    await until(() => !!undoOf("Removed the merge"), "the toast offers Undo");
    removals.settleRemovals(settledRemovals(server, removals.pendingRemovals(), clock));
    assert.ok(!shown(server).includes(item.key));
    const undo = undoOf("Removed the merge")!; toasts.dismissToast(toasts.toastsNow().find(x => x.actions.includes(undo))!.id);
    undo.onPress();
    assert.ok(shown(server).includes(item.key), `${outcome}: back on the click, with the request still out`);
    if (outcome === "release") {
      undoReply.release({ name: "the merge" });
      await until(() => removals.pendingRemovals()[`${w.id}/${item.key}`]?.confirmed === true, "the reply confirms it");
      assert.ok(shown(server).includes(item.key), "a copy from before the Undo doesn't take it away");
      removals.settleRemovals(settledRemovals(w, removals.pendingRemovals(), clock));
      assert.deepEqual(removals.pendingRemovals(), {});
    } else {
      undoReply.refuse(new Error("Follow-up is restarting."));
      await until(() => !shown(server).includes(item.key), "a refused Undo removes it again");
    }
  }
});

test("a \"Nobody's on it\" row leaves on the click and its Undo puts it back in its place", async t => {
  t.after(clear);
  const queue = { needs: [{ key: "ACME-1" }, { key: "ACME-2" }, { key: "ACME-3" }], timeZone: "UTC", revision: "r1" };
  assert.equal(withPendingIssues(queue, {}), queue, "an empty overlay keeps the object");
  let dismiss!: ReturnType<typeof useDismiss>;
  function Probe() { dismiss = useDismiss(); return null; }
  const reply = rpc.reply;
  let pendingReply!: { release: (v: unknown) => void; refuse: (e: Error) => void };
  rpc.reply = () => new Promise((release, refuse) => { pendingReply = { release, refuse }; });
  toasts.hosts.push(1);
  t.after(() => { rpc.reply = reply; toasts.hosts.pop(); });
  let r!: { unmount(): void };
  await act(async () => { r = create(createElement(QueryClientProvider, { client: testQueryClient() }, createElement(Probe, {}))); });
  t.after(() => r.unmount());
  const keys = (q: typeof queue) => withPendingIssues(q, removals.pendingRemovals()).needs.map(n => n.key);
  dismiss({ issue: "ACME-2" }, { restore: { need: queue.needs[1], index: 1 } });
  assert.deepEqual(keys(queue), ["ACME-1", "ACME-3"], "gone on the click, with the request still out");
  pendingReply.release({ name: "ACME-2" });
  await until(() => !!undoOf("Removed ACME-2"), "the toast offers Undo");
  const after = { ...queue, needs: [queue.needs[0]!, queue.needs[2]!], revision: "r2" };
  removals.settleRemovals(settledIssues(after, removals.pendingRemovals()));
  assert.deepEqual(removals.pendingRemovals(), {}, "the worker's queue without it settles it");
  undoOf("Removed ACME-2")!.onPress();
  assert.deepEqual(keys(after), ["ACME-1", "ACME-2", "ACME-3"], "Undo: back in its place on the click");
  pendingReply.release({ name: "ACME-2" });
  await until(() => removals.pendingRemovals()[`${ISSUES}/ACME-2`]?.confirmed === true, "the reply confirms it");
  removals.settleRemovals(settledIssues(queue, removals.pendingRemovals()));
  assert.deepEqual(removals.pendingRemovals(), {}, "settled by the queue with it back");
});
