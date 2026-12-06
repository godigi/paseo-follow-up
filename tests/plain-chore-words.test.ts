import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { controlWorkspace } from "../server/agent-actions";
import { Engine, type Gateway } from "../server/engine";
import { Store } from "../server/store";
import { tasksFor } from "../server/tasks";
import { testQueryClient } from "./support/query-client";
import { tempDir, testStore } from "./support/store-temp-dir";
import { activity } from "../shared/activity";
import { dismissPrint, needKey, needsYou, plainHeaderLine, workspaceSnoozed, type NeedItem } from "../shared/attention";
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
  for (const [w, title] of [[CHORES.finishBlocked(), "Open chat"], [CHORES.finishUncertain(), "Queue another check"], [CHORES.finishUncertainSpent(), "Open chat"]] as const) {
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


register("./support/native/hooks.mjs", import.meta.url);
type HostNode = { type: unknown; props: { accessibilityLabel?: string; onPress?: () => void; children?: unknown } };
type Rendered = { root: { findAll(fn: (n: HostNode) => boolean): HostNode[] }; unmount(): void };
const { create, act } = await import("react-test-renderer" as string) as {
  create(element: unknown): Rendered; act(work: () => void | Promise<void>): Promise<void>;
};
const { NeedsYouList } = await import("../client/needs-you");
const { rpc, rpcCalls } = await import("./support/native/plugin-client.mjs" as string) as {
  rpc: { reply(name: string, input: { workspaceId: string; retryBatchId?: string }): unknown };
  rpcCalls: { name: string; input: unknown }[];
};
const colors = new Proxy({}, { get: () => "#888888" });
const theme = new Proxy({ colors }, { get: (t, key) => key === "colors" ? t.colors : colors }) as never;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("stuck check UI offers only actions that survive reconciliation", async t => {
  const full = base({ prs: [merged()] });
  const task = tasksFor(full, clock).find(t => t.kind === "completion")!;
  assert.ok(task);
  const store = testStore(Store, await tempDir(t, "follow-check-retry-"));
  const gateway: Gateway = {
    observe: async () => ({ busy: false, reason: null, archived: false }),
    prepareRecovery: async () => { throw new Error("No recovery expected"); },
    send: async () => { throw new Error("Queueing a check must not send it"); },
    label: async () => {},
  };
  const engine = new Engine(store, { observe: async () => new Map() }, gateway, () => clock);
  const blocked = { ...full, batches: [answered(task, "blocked", "Waiting on the release note.")] };
  const uncertain = { ...full, batches: [batch(task, "uncertain", { sentAt: null })] };
  const reconcileRetry = (w: Workspace, id: string) => {
    const retried = controlWorkspace({ version: 1, workspaces: [structuredClone(w)] }, { workspaceId: w.id, retryBatchId: id }, clock);
    engine.settleTasks(retried);
    return retried;
  };
  const sendItem = (w: Workspace) => needsYou(w, clock).find(i => i.kind === "send" && i.finish);

  const oldBlockedRetry = reconcileRetry(blocked, blocked.batches[0].id);
  assert.equal(oldBlockedRetry.batches[0].state, "blocked");
  assert.equal(oldBlockedRetry.batches[1].state, "cancelled");
  assert.equal(sendItem(oldBlockedRetry), undefined);
  // An acknowledgment can settle a blocked check before the delivery callback records its send time.
  const earlyBlock = { ...full, batches: [answered(task, "blocked", "Waiting on the release note.", { sentAt: null })] };
  for (const w of [blocked, earlyBlock, uncertain]) {
    const copy = provisionalWorkspace(listed(w));
    const items = needsYou(copy, clock);
    const menu = flatItems(rowMenu({ s: buildHome({ rows: [], tracked: [copy], paseo: [], now: clock }).byKey.get("ws:workspace")!,
      w: copy, flagged: false, needs: items }));
    const shouldQueue = w === uncertain;
    assert.equal(menu.find(i => i.action === "retry_batch")?.label, shouldQueue ? "Queue another check" : undefined);
    assert.ok(menu.some(i => i.action === "open_chat" && i.label === "Open chat"));

    const client = testQueryClient();
    const opened: string[] = [];
    let retried: Workspace | undefined;
    let mounted!: Rendered;
    const oldReply = rpc.reply;
    rpcCalls.length = 0;
    rpc.reply = (name, input) => {
      if (name !== "follow.control") return oldReply(name, input);
      assert.equal(input.retryBatchId, w.batches[0].id);
      retried = reconcileRetry(w, input.retryBatchId);
      return retried;
    };
    try {
      await act(() => {
        mounted = create(createElement(QueryClientProvider, { client },
          createElement(NeedsYouList, { workspace: copy, theme, compact: true, now: clock, rows: items, actions: { openAgent: id => opened.push(id) } })));
      });
      const action = (label: string) => mounted.root.findAll(node => typeof node.type === "string" && node.props.accessibilityLabel === label && typeof node.props.onPress === "function");
      assert.equal(action("Queue another check").length, shouldQueue ? 1 : 0);
      assert.equal(action("Open chat").length, 1);
      const button = action(shouldQueue ? "Queue another check" : "Open chat")[0];
      await act(async () => { button.props.onPress!(); });
      const mutations = rpcCalls.filter(call => call.name === "follow.control");
      if (shouldQueue) {
        assert.deepEqual(mutations, [{ name: "follow.control", input: { workspaceId: w.id, retryBatchId: w.batches[0].id } }]);
        assert.ok(retried && sendItem(retried));
        assert.equal(retried.batches[1].attempts, 2);
      } else {
        assert.deepEqual(opened, [w.mainAgentId]);
        assert.deepEqual(mutations, []);
      }
    } finally {
      rpc.reply = oldReply;
      await act(() => { mounted?.unmount(); });
      client.clear();
    }
  }

  const withOlderDelivery = { ...uncertain, batches: [answered(task, "completed", "Already checked."), ...uncertain.batches] };
  const reopened = { ...uncertain, prs: base().prs };
  for (const w of [withOlderDelivery, reopened]) {
    const item = needsYou(w, clock).find(i => i.kind === "retry")!;
    assert.equal(retryMove(item).title, "Open chat");
    assert.equal(sendItem(reconcileRetry(w, item.batchId)), undefined);
  }
});

test("Needs-you rendering deduplicates a question detail in both layouts and keeps a distinct detail", async () => {
  const w = base();
  const question: Extract<NeedItem, { kind: "question" }> = { kind: "question", key: "question:Q1", questionId: "Q1", title: "Q1 · Which fix should ship?",
    detail: "Which fix should ship?", state: "waiting", big: null };
  for (const compact of [false, true]) {
    for (const detail of [question.detail, "Choose the version to release."]) {
      const client = testQueryClient();
      let mounted!: Rendered;
      try {
        await act(() => {
          mounted = create(createElement(QueryClientProvider, { client }, createElement(NeedsYouList, {
            workspace: w, theme, compact, now: clock, rows: [{ ...question, detail }], actions: { openQuestion: () => {} },
          })));
        });
        assert.ok(mounted.root.findAll(n => typeof n.type === "string" && n.props.children === question.title).length);
        const shown = mounted.root.findAll(n => typeof n.type === "string" && n.props.children === detail);
        assert.equal(shown.length > 0, detail !== question.detail);
      } finally {
        await act(() => { mounted?.unmount(); });
        client.clear();
      }
    }
  }
});
