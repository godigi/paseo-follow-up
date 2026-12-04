// Invariant 247, a-turn-end-check-never-interrupts: Follow-up's queued turn-end check is about one turn. It never goes
// into a running turn (Paseo steers a message in and force-cancels a turn that doesn't settle), one that a newer turn
// followed is dropped (that turn's own end is checked), and a cancel that follows Follow-up's own send to that agent is
// never read as the developer's Stop. 2026-12-03 harness: the check went into the developer's next turn, Paseo
// force-canceled it ("cancelAgentRun: acknowledged turn still active after timeout"), the newer turn wasn't seen yet,
// and the workspace was held with "You stopped the main agent".
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { turnEndDelivery, turnEndItemId, isTurnEndItem, TURN_END_SUPERSEDED, TURN_END_WAITS } from "../server/turn-end";
import { cancelCause, holdOnTurnEnd, ourSendCanceled, OUR_SEND_CANCEL_MS, interruptionHold } from "../shared/status";
import { testQueue } from "./support/queue";
import { tempDir } from "./support/store-temp-dir";
import { workspace } from "./fixtures";

test("a turn-end check is dropped after a newer turn and waits while a turn runs", () => {
  assert.deepEqual(turnEndDelivery({ turnId: "t1", latestTurn: "t2", running: true }), { cancel: TURN_END_SUPERSEDED }, "the developer's next turn already started: its own end is checked");
  assert.deepEqual(turnEndDelivery({ turnId: "t1", latestTurn: "t2", running: false }), { cancel: TURN_END_SUPERSEDED }, "even once that turn ended");
  assert.deepEqual(turnEndDelivery({ turnId: "t1", latestTurn: "t1", running: true }), { defer: TURN_END_WAITS }, "never into a running turn");
  assert.deepEqual(turnEndDelivery({ turnId: null, latestTurn: "t2", running: true }), { defer: TURN_END_WAITS });
  assert.equal(turnEndDelivery({ turnId: "t1", latestTurn: "t1", running: false }), null, "its own turn, idle: it goes");
  // A turn end reported without a turn id (the harness's evidence: every turn-end item was keyed by its messageId).
  assert.deepEqual(turnEndDelivery({ turnId: null, latestTurn: null, running: false, startedSince: true }), { cancel: TURN_END_SUPERSEDED }, "a turn started after the check was queued");
  assert.equal(turnEndDelivery({ turnId: null, latestTurn: null, running: false, startedSince: false }), null);
  assert.ok(isTurnEndItem(turnEndItemId("a1", "t1", "m")) && !isTurnEndItem("message:a1:m"));
});

test("through the queue: a turn-end check never reaches a running or newer turn", async t => {
  const directory = await tempDir(t, "turn-end-queue-");
  const { queue, delivered } = await testQueue(directory);
  const turn = { latest: "t1", running: true };
  queue.register("message", {
    async resolve(item) {
      if (isTurnEndItem(item.id)) { const held = turnEndDelivery({ turnId: item.ref.turnId ?? null, latestTurn: turn.latest, running: turn.running }); if (held) return held; }
      return { target: { workspaceId: null, recipients: [item.ref.agentId!] } };
    },
    async project() {},
  });
  queue.start();
  queue.enqueue({ id: turnEndItemId("a1", "t1", "m1"), kind: "message", key: "w1", ref: { agentId: "a1", turnId: "t1" }, messageId: "m1", text: "Follow-up turn-end check: …", priority: "now", state: "queued" });
  await queue.idle();
  assert.equal(delivered.length, 0, "the agent is in a turn: nothing goes into it");
  assert.equal(queue.list().items[0]?.reason, TURN_END_WAITS);
  turn.latest = "t2";
  await queue.retry(turnEndItemId("a1", "t1", "m1")).catch(() => undefined);
  await queue.idle();
  assert.equal(delivered.length, 0, "a newer turn started: dropped, never sent");
  assert.equal(queue.list().recent.find(i => i.id === turnEndItemId("a1", "t1", "m1"))?.state, "cancelled");
  queue.stop(); await queue.flush();
});

test("a cancel right after Follow-up's own send is never the developer's Stop, even before the newer turn shows", async t => {
  // The race: the cancel's turn_ended is handled before the turn the send started is seen (newerTurn false).
  assert.equal(cancelCause({ reason: "interrupted", prompt: "the developer's quick next prompt", newerTurn: false, ourSend: true }), "replaced");
  assert.equal(cancelCause({ reason: "interrupted", prompt: null, newerTurn: false, ourSend: false }), "stop", "no send of ours: still the developer's Stop");
  const w = workspace({ mainAgentId: "main" });
  const at = "2026-12-03T12:17:01.004Z";
  assert.equal(holdOnTurnEnd(w, { agentId: "main", turnId: "t2", at, outcome: { kind: "canceled", reason: "interrupted" }, prompt: "go", newerTurn: false, ourSend: true }), false);
  assert.notEqual(w.hold, interruptionHold("canceled"), "no \"You stopped the main agent\" hold");
  // The window: from just before the send starts (clocks) to OUR_SEND_CANCEL_MS after it; nothing without a send.
  const sent = Date.parse(at) - 2_100;
  assert.ok(ourSendCanceled(sent, Date.parse(at)));
  assert.ok(!ourSendCanceled(sent, sent + OUR_SEND_CANCEL_MS + 1), "a Stop long after our send is the developer's");
  assert.ok(!ourSendCanceled(sent, sent - 5_000), "a cancel before our send isn't ours");
  assert.ok(!ourSendCanceled(null, Date.parse(at)));

  // The queue records the send's start before Paseo answers, so a cancel handled while the send is in flight sees it.
  const directory = await tempDir(t, "turn-end-send-");
  let during: number | null = null;
  const { queue } = await testQueue(directory, { deliver: async target => { during = queue.lastSendTo("a1"); return target.recipients[0]!; } });
  queue.register("message", { async resolve(item) { return { target: { workspaceId: null, recipients: [item.ref.agentId!] } }; }, async project() {} });
  queue.start();
  assert.equal(queue.lastSendTo("a1"), null);
  queue.enqueue({ id: "message:a1:m2", kind: "message", key: "w1", ref: { agentId: "a1" }, messageId: "m2", text: "hello", priority: "now", state: "queued" });
  await queue.idle();
  assert.equal(typeof during, "number", "set before deliverTo returns");
  queue.stop(); await queue.flush();
});

test("the worker wires both: the message channel holds turn-end checks, and a turn end passes our send", async () => {
  const source = await readFile(join(import.meta.dirname, "..", "index.server.ts"), "utf8");
  assert.match(source, /if \(isTurnEndItem\(item\.id\)\) \{[^}]*?const held = turnEndDelivery\(/, "the message channel's resolve checks every turn-end item");
  assert.match(source, /ourSendCanceled\(queue\.lastSendTo\(event\.agent\.id\)/, "agent.turn_ended reads the queue's last send");
  assert.match(source, /turnEnded\(store, [^)]*\{[^}]*\bourSend\b[^}]*\}\)/, "and passes it to the hold");
  assert.match(source, /ref: \{ agentId, \.\.\.\(turnId \? \{ turnId \} : \{\}\) \}/, "the check carries the turn it is about");
  assert.match(source, /startedSince: startedAt !== undefined && startedAt > Date\.parse\(item\.createdAt\)/, "and, without a turn id, when it was queued");
});
