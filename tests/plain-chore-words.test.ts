import test from "node:test";
import assert from "node:assert/strict";
import { activity } from "../shared/activity";
import { dismissPrint, needKey, needsYou, plainHeaderLine, workspaceSnoozed } from "../shared/attention";
import { DEVELOPER } from "../shared/actor";
import { drawnHead, pillState } from "../shared/headline";
import { buildHome, drawnRow } from "../shared/home";
import { listEntries } from "../shared/list-entries";
import { digestFile, workstreams } from "../shared/overseer";
import { homeSearchDocs, homeSearchResults, indexDocs } from "../shared/search";
import { listEntry, provisionalWorkspace } from "../shared/list";
import { drawn, plainDoneLine, plainFinishLine, retryMove, sendToast } from "../shared/plain-words";
import { flatItems, rowMenu } from "../shared/row-menu";
import { DONE_CHECK_DECLARED, interruptionHold } from "../shared/status";
import { dismissItem, undoDismissItem } from "../server/dismiss";
import { clock } from "./fixtures";
import forkMain from "./fixtures/chore-words-fork-main.json";
import { ago, answered, base, batch, CHORES, conflictTask, finishTask, merged, QUOTE, refusal } from "./support/chore-words";
import type { Workspace } from "../shared/model";
import type { InboxRow } from "../shared/inbox";

const finishFlag = {
  agentId: "main-agent", title: "Dana", workspaceId: "workspace", workspaceTitle: "Invoice export", status: "idle",
  needs: { since: ago(30_000), reasons: [{ reason: "finished", at: ago(30_000), detail: "Turn finished" }] },
  snooze: null, brief: null,
} as InboxRow;

function listed(w: Workspace) {
  const entry = listEntry(w);
  assert.equal(entry.archived, false);
  return entry;
}

test("the Home row keeps every PR reference in the check's reason, including the one named by its chip", () => {
  const quote = "Do not deploy #1.\nThe main agent should check the batch.";
  const w = base({ prs: [merged()], batches: [answered(finishTask, "completed", quote)] });
  for (const copy of [w, listed(w), provisionalWorkspace(listed(w))]) {
    const row = buildHome({ rows: [finishFlag], tracked: [copy], paseo: [], now: clock }).byKey.get("agent:main-agent")!;
    assert.equal(row.pr?.label, "#1");
    assert.equal(row.line, "Turn finished");
    assert.equal(drawnRow(row).line, `Not confirmed finished · The agent's words: ${quote}`);
    const pill = pillState({ row: finishFlag, now: clock, recent: null, items: [], plainDone: plainFinishLine(copy, clock) });
    assert.equal(pill?.mode === "flag" && drawnHead(pill.headline).line, drawnRow(row).line);
  }
  assert.equal(w.batches[0]!.result, quote);
});

test("Activity requires both a completion check and a recorded declaration before translating its result", () => {
  const repair = answered(conflictTask, "completed", DONE_CHECK_DECLARED);
  const check = answered(finishTask, "completed", DONE_CHECK_DECLARED);
  const declared = { declaredAt: check.settledAt!, summary: "Verified" };
  const legacy = base({ prs: [merged()], batches: [check] });
  assert.equal(activity(base({ batches: [repair], completion: declared })).find(r => r.key.startsWith("done:"))?.detail, DONE_CHECK_DECLARED);
  assert.equal(activity(legacy).find(r => r.key.startsWith("done:"))?.detail, DONE_CHECK_DECLARED);
  assert.deepEqual(plainDoneLine(legacy), { line: `Not confirmed finished · ${DONE_CHECK_DECLARED}`, verbatim: true });
  assert.equal(activity({ ...legacy, completion: { ...declared, declaredAt: ago(120_000) } }).find(r => r.key.startsWith("done:"))?.detail, DONE_CHECK_DECLARED);
  assert.equal(activity({ ...legacy, completion: declared }).find(r => r.key.startsWith("done:"))?.detail, "Confirmed finished.");
  const older = { ...legacy, batches: [{ ...check, sentAt: null, result: QUOTE }] };
  assert.equal(plainDoneLine(older)?.line, `Not confirmed finished · ${QUOTE}`);
});

test("released finish check actions track queueing, sending and delivery", () => {
  const pending = CHORES.finishQueued();
  const items = needsYou(pending, clock);
  const menu = flatItems(rowMenu({ s: buildHome({ rows: [], tracked: [pending], paseo: [], now: clock }).byKey.get("ws:workspace")!, w: pending, flagged: false, needs: items }));
  assert.ok(menu.some(i => i.action === "send_repairs" && i.label === "Ask an agent to check"));
  assert.equal(plainHeaderLine(pending, clock).text, "Not yet confirmed finished");
  for (const [w, line] of [[CHORES.finishSending(), "Sending the check"], [CHORES.finishSent(), "Check sent, waiting for confirmation"]] as const) {
    assert.equal(plainHeaderLine(w, clock).text, line);
    assert.equal(sendToast(w.batches[0]).text, line);
  }
  assert.deepEqual(sendToast(undefined), { text: "Send requested", variant: "info" });
  assert.deepEqual(sendToast(batch(conflictTask, "sending")), { text: "Sending the repairs", variant: "info" });
  for (const [w, title] of [[CHORES.finishBlocked(), "Queue another check"], [CHORES.finishUncertainSpent(), "Open chat"]] as const) {
    const retry = needsYou(w, clock).find(i => i.kind === "retry")!;
    assert.equal(retryMove(retry).title, title);
  }
});

test("display wording preserves dismissed and Later identities from before the change", () => {
  for (const name of Object.keys(forkMain) as (keyof typeof forkMain)[]) {
    const before = forkMain[name];
    const w = CHORES[name]();
    const item = needsYou(w, clock)[0]!;
    assert.ok(item.plain);
    assert.deepEqual({ key: item.key, title: item.title, laterKey: needKey(item), print: dismissPrint(item, w) },
      { key: before.key, title: before.title, laterKey: before.laterKey, print: before.print });
    const digest = digestFile("overseer", workstreams({ rows: [], tracked: [w], paseo: [], now: clock }), clock);
    assert.equal(digest.hash, before.digestHash);
    w.snooze = { at: ago(1), until: "next-event", keys: [before.laterKey] };
    const later = listed(w);
    assert.ok(workspaceSnoozed(later, needsYou(later, clock), clock));
    assert.ok(!workspaceSnoozed(later, [{ ...item, title: item.title + " changed", ...("detail" in item ? { detail: item.detail + " changed" } : {}) }], clock));
    w.dismissed = [{ key: before.key, print: before.print, title: before.title, at: ago(1), by: "developer" }];
    assert.ok(!needsYou(provisionalWorkspace(listed(w)), clock).some(i => i.key === item.key));
    undoDismissItem(w, item.key, DEVELOPER);
    assert.ok(needsYou(w, clock).some(i => i.key === item.key));
    dismissItem(w, item.key, DEVELOPER, clock);
    assert.equal(w.dismissed.at(-1)?.title, before.title);
  }
});

test("only recorded refusals and pauses are rewritten, including after a list round trip", () => {
  const manual = base({ hold: interruptionHold("failed"), mainAgentTitle: "the main agent" });
  assert.equal(drawn(needsYou(manual, clock)[0]!).detail, manual.hold);
  assert.match(drawn(needsYou(CHORES.pausedFailed(), clock)[0]!).detail!, /Paused: an agent stopped/);
  const refused = CHORES.finishRefused();
  const realAnswer = CHORES.finishBlocked();
  realAnswer.batches[0]!.acknowledgmentError = refusal(ago(1));
  for (const [w, expected] of [[refused, "Follow-up couldn't record the agent's answer. Check the chat, then retry."], [realAnswer, `The agent's words: ${QUOTE}`]] as const) {
    for (const copy of [w, listed(w), provisionalWorkspace(listed(w))]) {
      assert.equal(drawn(needsYou(copy, clock).find(i => i.kind === "retry")!).detail, expected);
    }
  }
  assert.equal(sendToast(answered(conflictTask, "blocked", "Another batch is still open")).text, "Another batch is still open");
  assert.match(plainHeaderLine(CHORES.gone(), clock).text, /Start a new agent in this workspace/);
  assert.equal(drawn(needsYou(CHORES.personReturned(), clock)[0]!).detail, "The agent's words: Only the owner can pick the winning side.");
  assert.equal(drawn(needsYou(CHORES.part(), clock)[0]!).detail, `The agent's words: ${QUOTE}`);
});


test("Home search highlights the visible words in place", () => {
  const w = CHORES.finishQueued();
  const model = buildHome({ rows: [], tracked: [w], paseo: [], now: clock });
  const results = homeSearchResults(indexDocs(homeSearchDocs({ model, paseo: [], tracked: [w] })), "can check and confirm", { now: clock });
  const entry = listEntries({ model, closed: new Set(), openProjects: new Set(), pages: {}, results, briefLine: null, hits: null, filter: null, overseer: false, touch: false, afterNeeds: false }).find(e => e.type === "result");
  assert.ok(entry?.hit.lineRanges?.length);
  assert.equal(entry.hit.via, null);
});
