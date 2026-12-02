import { tempDir, testStore } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { prStates, type NeedsYouCall } from "../shared/brief";
import { buildHome, homeCounts } from "../shared/home";
import { pillState } from "../shared/headline";
import { nextAfter, sectionOf, type InboxRow, type Reason } from "../shared/inbox";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import type { Workspace } from "../shared/model";
import { mergeNoticeViolations, violations } from "../shared/status-invariants";
import { needsYouQuestions } from "../server/questions";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { clock, pr, snapshot, workspace } from "./fixtures";

const iso = (m = 0) => new Date(clock + m * 60_000).toISOString();
const merged = (number = 12) => pr({ key: `example/app#${number}`, number, agentMerges: false, snapshot: snapshot({ title: "Add backoff", state: "MERGED" }) });
const ws = (patch: Partial<Workspace> = {}) => workspace({ title: "Billing retries", prs: [merged()], ...patch });
const question = { id: "Q1", title: "Retry declined cards?", question: "Should declined cards retry?", background: null, big: null, options: [{ letter: "A", label: "No" }], recommend: "A", links: [], prKey: null, taskId: null, taskRevision: null, askedBy: "main-agent", askedAt: iso(-5), mode: "work-around", answer: null, closed: null } as never;
const row = (reasons: Reason[], patch: Partial<InboxRow> = {}): InboxRow => ({ agentId: "main-agent", workspaceId: "workspace", title: "Main", workspaceTitle: "Billing retries", multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: iso(), needs: { reasons: reasons.map(reason => ({ reason, at: iso(), detail: reason.startsWith("pr_") ? "#12 merged" : "Done", dedupeKey: reason, ...(reason.startsWith("pr_") ? { title: "Add backoff" } : {}) })), since: iso() },
  snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch });
const home = (r: InboxRow, w = ws()) => buildHome({ now: clock, rows: [r], tracked: [w], paseo: [] });

// ---------- a-merge-notice-is-never-an-ask ----------
// "Merged: <PR title>" sat in Needs you, counted with the asks, with nothing for the developer to answer.

test("a merged or closed PR's notice alone is not in Needs you: the workspace sits on the quiet side", () => {
  const nothing = { kind: "done" as const, source: "agent" as const, state: "open" as const, ask: "Nothing needed", questionIds: [] };
  const silent = { kind: "unknown" as const, source: "none" as const, state: "open" as const, ask: "No ask stated", questionIds: [] };
  for (const reason of ["pr_merged", "pr_closed"] as const) for (const brief of [null, nothing, silent]) {
    const r = row([reason], { brief });
    assert.notEqual(sectionOf(r, clock), "needs", reason);
    const model = home(r);
    assert.equal(homeCounts(model).needs, 0, reason);
    assert.equal([...model.byKey.values()].find(s => s.workspaceId === "workspace")?.group, "quiet", reason);
    assert.equal(nextAfter([r], null, clock), null, "Sign off & next never opens a notice");
    assert.deepEqual(mergeNoticeViolations([r], model, clock), []);
  }
});

test("the notice stays on the agent's pill, where it is signed off", () => {
  const pill = pillState({ row: row(["pr_merged"]), items: [], recent: null, now: clock });
  assert.equal(pill?.mode === "flag" && pill.headline.key, "pr_merged");
});

test("a real ask beside the notice keeps Needs you", () => {
  const asking = row(["pr_merged"], { brief: { kind: "action", source: "agent", state: "open", ask: "Rotate the staging key", questionIds: [] } });
  assert.equal(sectionOf(asking, clock), "needs");
  assert.equal(homeCounts(home(asking)).needs, 1);
  assert.equal(sectionOf(row(["finished", "pr_merged"]), clock), "needs", "a finish waiting for sign-off is its own flag");
  // The workspace's own ask speaks for it, as the workspace's row.
  const asked = home(row(["pr_merged"]), ws({ questions: [question] }));
  const needing = [...asked.byKey.values()].filter(s => s.group === "needs");
  assert.deepEqual(needing.map(s => s.word), ["Question"]);
});

test("a running agent's merge notice cannot hide a tracked question or actionable merge from Home", () => {
  const r = row(["pr_merged"], { status: "running" });
  const running = { runtimeBusy: true };
  const asked = home(r, ws({ ...running, questions: [question] }));
  assert.equal(asked.byKey.get("ws:workspace")?.word, "Question");
  assert.equal(homeCounts(asked).needs, 1);
  const actionable = pr({ key: "example/app#13", number: 13, agentMerges: false, snapshot: snapshot({ state: "OPEN", title: "Add retry tests", reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) });
  const merging = home(r, ws({ ...running, prs: [merged(), actionable] }));
  assert.equal(merging.byKey.get("ws:workspace")?.word, "Merge");
  assert.equal(homeCounts(merging).needs, 1);
});

test("the pill and Home agree: the workspace's own item headlines over the notice", () => {
  const send = { kind: "send", key: "send:1", batchId: "b", what: "1 repair", title: "1 repair ready", detail: "" } as never;
  const pill = pillState({ row: row(["pr_merged"]), items: [send], recent: null, now: clock });
  assert.notEqual(pill?.mode === "flag" && pill.headline.key, "pr_merged");
  assert.equal(pill?.mode === "flag" && pill.headline.line, "1 repair ready");
});

test("a running agent with a notice is Working; a snoozed one waits in Later", () => {
  assert.equal(sectionOf(row(["pr_merged"], { status: "running" }), clock), "running");
  assert.equal(sectionOf(row(["pr_merged"], { snooze: { until: "next-event", at: iso() } as never }), clock), "later");
});

test("a-merge-notice-is-never-an-ask holds over the workspace", () => {
  assert.deepEqual(violations(ws(), clock).filter(v => v.id === "a-merge-notice-is-never-an-ask"), []);
});

// ---------- a-done-preserves-the-older-ask ----------
// An agent asked the developer to push a change, later did it itself and said nothing was needed; the ask stayed open.

const agent: AgentInfo = { id: "main-agent", workspaceId: "workspace", parentAgentId: null, title: "Main", status: "idle", archivedAt: null, updatedAt: iso(), lastUserMessageAt: null, requiresAttention: false, attentionReason: null };
const push: NeedsYouCall = { ask: "Push the retry change, or allow me to", kind: "action" };
const done: NeedsYouCall = { ask: "Nothing needed. Pushed the retry change.", kind: "done" };
async function turns(t: TestContext, options: { status?: string } = {}) {
  setReviewerConfig(emptyReviewerConfig());
  const dir = await tempDir(t, "done-preserves-");
  const info = { ...agent };
  const directory: Directory = { async agents() { return [info]; }, async workspaces() { return [{ id: "workspace", name: "Billing retries" }]; }, async agent() { return info; }, async tail() { return [{ type: "assistant_message", text: "Done." }]; }, async clearAttention() {} };
  let now = clock;
  let record: { at: number; turnId: string; call: NeedsYouCall; questionIds?: string[] } | null = null;
  const box: Inbox = testStore(Inbox, dir, {
    enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory,
    sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
    guard: async () => null, graceMs: 5, now: () => now,
    briefs: { async sink() {}, async call() { return record; }, async pr() { return prStates(ws()).at(-1) ?? null; }, async prs() { return []; } },
  });
  let n = 0;
  return {
    box,
    async turn(call: NeedsYouCall | null, extra: { questionIds?: string[]; status?: string } = {}) {
      const turnId = `t${++n}`; now += 60_000; info.status = extra.status ?? options.status ?? "idle";
      if (call) record = { at: now, turnId, call, questionIds: extra.questionIds };
      await box.turnEnded({ id: agent.id, workspaceId: "workspace", parentAgentId: null }, { kind: "completed" }, turnId);
      return (await box.store.snapshot()).entries[agent.id]!;
    },
  };
}

test("F7 keeps earlier real asks and their flags across a quiet done", async t => {
  for (const ask of [push, { ask: "Push it now or after review?", kind: "decision" as const }, { ask: "Review the retry change", kind: "review" as const }]) {
    const s = await turns(t);
    const first = await s.turn(ask);
    const after = await s.turn(done);
    assert.deepEqual(after.needs, first.needs, ask.kind);
    assert.deepEqual(after.brief, first.brief);
  }
});

test("a dismissed ask rewritten to done cannot supersede a different ask", async t => {
  const s = await turns(t);
  await s.turn(push);
  await s.box.dismiss(agent.id, false);
  const other = await s.turn({ ask: "Approve the release notes", kind: "action" });
  const dismissed = await s.box.dismissedAsk(agent.id);
  assert.equal(dismissed?.ask, push.ask);
  const after = await s.turn({ ...push, kind: "done" }); // A repeated dismissed ask reaches the inbox as done.
  assert.deepEqual(after.needs, other.needs);
  assert.deepEqual(after.brief, other.brief);
});

test("a tracked question keeps its brief when finish flags are off and a later done arrives", async t => {
  const s = await turns(t);
  await s.box.act({ action: "set_finish_flags", agentIds: [agent.id], value: false });
  const first = await s.turn({ ask: "Approve the release notes", kind: "decision" }, { questionIds: ["Q1"] });
  assert.equal(first.brief?.flagged, false);
  assert.deepEqual(first.brief?.questionIds, ["Q1"]);
  assert.deepEqual((await s.turn(done)).brief, first.brief, "the settlement callback has no superseded card to close");
});

test("a same-turn done does not close questions created by the preceding call", () => {
  const w = ws();
  const first = needsYouQuestions(w, agent.id, {
    kind: "decision", decisions: [{ question: "Approve the release notes?" }],
  }, "work-around", clock, null);
  assert.equal(first.createdIds.length, 1);
  needsYouQuestions(w, agent.id, done, "work-around", clock, first);
  assert.equal(w.questions[0].closed, null);
});

test("a later plain finish leaves the older ask open", async t => {
  const s = await turns(t);
  const before = await s.turn(push);
  const after = await s.turn(null);
  assert.equal(after.brief?.id, before.brief?.id);
  assert.deepEqual(after.needs, before.needs);
});

test("an ask over tracked questions outlives a done, and so does any ask while the agent is only still running", async t => {
  const tracked = await turns(t);
  const asked = await tracked.turn({ ask: "Push it now or after review?", kind: "decision" }, { questionIds: ["Q1"] });
  const kept = await tracked.turn(done);
  assert.equal(kept.brief?.id, asked.brief?.id);
  assert.ok(kept.needs);
  const running = await turns(t);
  const first = await running.turn(push);
  const still = await running.turn(null, { status: "running" });
  assert.equal(still.brief?.id, first.brief?.id);
  assert.ok(still.needs);
});
