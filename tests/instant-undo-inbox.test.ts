import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { bundleStores, fakeHost, settle } from "./client-stores";

// every-remove-is-instant (AGENTS.md invariant 202, amended): an agent's ask leaves on the x at once (InboxStore.dismiss
// patches the row), but its Undo waited for follow.dismiss and the next inbox read, 8-14 s in the harness. The store now
// keeps the row as it was and puts it back on the click, holding it while the worker's copy still shows the dismissal.
// Fictional: one agent on acme's checkout asks for a decision.
const at = "2026-12-02T10:00:00.000Z";
const asking = { agentId: "a1", workspaceId: "w1", title: "Checkout", workspaceTitle: "Checkout", multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null,
  needs: { reasons: [{ kind: "decision", dedupeKey: "decision:1", text: "Pick the retry cap", at }], since: at }, snooze: null, signedOffAt: null, undoable: false, muteTurn: false, seq: 1, brief: null };
const list = (rows: unknown[], etag: string) => ({ etag, enabled: true, rows, unsorted: null, firstRun: false, batchUndo: null, signOffs: 0, error: null, overseer: null });

test("an agent's ask's Undo puts the row back on the click; a stale read keeps it; a refusal lets go", { timeout: 60_000 }, async () => {
  const stores = await bundleStores();
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-12-02T10:01:00Z") });
  const answers: Record<string, unknown> = { "follow.inbox-list": list([asking], "e1") };
  const host = fakeHost(false, answers);
  const inbox = stores.createInboxStore(host.client as never) as unknown as { rows(): unknown[]; dismiss(agentId: string, undo?: boolean): Promise<unknown>; refresh(): void; stop(): void };
  const tick = async (ms: number) => { for (let t = 0; t < ms; t += 250) { mock.timers.tick(250); await settle(); } };
  try {
    await tick(1_000);
    const flagged = () => !!(inbox.rows() as { agentId: string; needs: unknown }[]).find(r => r.agentId === "a1")?.needs;
    assert.ok(flagged(), "the fixture's agent asks");
    answers["follow.dismiss"] = { name: "the agent's ask" };
    const dismissedCopy = { ...asking, needs: null, signedOffAt: "2026-12-02T10:01:00.000Z", undoable: true, seq: 2 };
    answers["follow.inbox-list"] = list([dismissedCopy], "e2");
    await inbox.dismiss("a1");
    await tick(500);
    assert.ok(!flagged(), "dismissed");

    let release!: (v: unknown) => void; let refuse!: (e: Error) => void;
    answers["follow.dismiss"] = new Promise((res, rej) => { release = res; refuse = rej; });
    const undo = inbox.dismiss("a1", true);
    assert.ok(flagged(), "back on the click, with the request still out");
    release({ name: "the agent's ask" }); await undo;
    await tick(500);
    assert.ok(flagged(), "a read from before the Undo landed doesn't take it away");
    answers["follow.inbox-list"] = list([{ ...asking, seq: 3 }], "e3");
    inbox.refresh(); await tick(500);
    assert.ok(flagged(), "the worker's copy has it back");

    // Dismissed again, then a refused Undo: the row reads dismissed, as the worker has it.
    answers["follow.dismiss"] = { name: "the agent's ask" };
    answers["follow.inbox-list"] = list([{ ...dismissedCopy, seq: 4, signedOffAt: "2026-12-02T10:02:00.000Z" }], "e4");
    await inbox.dismiss("a1"); await tick(500);
    answers["follow.dismiss"] = new Promise((res, rej) => { release = res; refuse = rej; });
    const refused = inbox.dismiss("a1", true).catch(() => "refused");
    assert.ok(flagged());
    refuse(new Error("Follow-up is restarting.")); assert.equal(await refused, "refused");
    assert.ok(!flagged(), "a refused Undo lets go");
  } finally { inbox.stop(); mock.timers.reset(); }
});
