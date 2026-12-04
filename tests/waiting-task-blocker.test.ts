import test from "node:test";
import assert from "node:assert/strict";
import { taskStatus, type TaskAgents } from "../shared/task-status";
import { taskViewRow } from "../shared/task-view";
import { liveLine } from "../shared/attention";
import { INVARIANTS } from "../shared/status-invariants";
import type { Obligation, Workspace } from "../shared/model";
import { pr, workspace } from "./fixtures";

/**
 * Invariant 212, `a-waiting-task-names-its-blocker`: a waiting task said "Re-check Dec 9" while another agent
 * was running the work it waited on, so the developer couldn't tell what it waited on. Its line is derived from what the
 * task already stores: the agent recorded on it while that agent runs, its PRs and stage, its re-check date.
 */
const now = Date.parse("2026-11-20T10:00:00Z");
const ws = (o: Partial<Obligation>, taskAgents?: TaskAgents): Workspace => workspace({ prs: [pr({ key: "example/app#7", number: 7 })], ...(taskAgents ? { taskAgents } : {}),
  obligations: [{ id: "t1", title: "Publish the docs bundle", status: "waiting", afterPrs: [], evidence: "", enable_follow_up: false, revision: 0, ...o }] });
const line = (o: Partial<Obligation>, agents: TaskAgents = {}) => { const w = ws(o, agents); return taskStatus(w.obligations[0], w, agents, now); };
const agents: TaskAgents = { "sub-9": { title: "Bundle builder", state: "working" }, "sub-8": { title: "Copy pass", state: "idle" } };

test("a waiting task on a PR names the PR and the stage", () => {
  assert.equal(line({ afterPrs: ["example/app#7"], dependencyStage: "merged" }).text, "After #7 merges");
  assert.equal(line({ afterPrs: ["example/app#7"], dependencyStage: "deployed" }).text, "After #7 deploys");
});

test("a waiting task with a running agent on it names that agent, and opens it", () => {
  assert.deepEqual(line({ workingAgentId: "sub-9", recheckAt: "2026-11-23T00:00:00.000Z" }, agents),
    { text: "Waiting on Bundle builder · working · re-check Nov 23", tone: "working", agentId: "sub-9", link: "Open agent" });
  assert.equal(line({ workingAgentId: "sub-9", afterPrs: ["example/app#7"], dependencyStage: "merged" }, agents).text, "Waiting on Bundle builder · working · after #7 merges");
});

test("an agent that isn't running is not what a waiting task waits on: the PR or re-check label alone, as before", () => {
  const states: TaskAgents = { idle: { title: "Copy pass", state: "idle" }, closed: { title: "Old pass", state: "closed" }, archived: { title: "Gone pass", state: "archived" }, "main-agent": { title: "Main", state: "working" } };
  for (const id of ["idle", "closed", "archived", "unlisted", "main-agent"]) {
    assert.deepEqual(line({ workingAgentId: id, afterPrs: ["example/app#7"], dependencyStage: "merged" }, states), { text: "After #7 merges", tone: "scheduled", agentId: null }, id);
    assert.equal(line({ workingAgentId: id, recheckAt: "2026-11-23T00:00:00.000Z" }, states).text, "Re-check Nov 23", id);
  }
});

test("a waiting task on a date names the date", () => {
  assert.equal(line({ recheckAt: "2026-11-23T00:00:00.000Z" }).text, "Re-check Nov 23");
});

test("the row, the sheet and the live line read the same words", () => {
  const w = ws({ workingAgentId: "sub-9", recheckAt: "2026-11-23T00:00:00.000Z" }, agents);
  assert.equal(taskViewRow(w.obligations[0], w, agents, now).meta, "Waiting on Bundle builder · working · re-check Nov 23");
  assert.equal(liveLine(w, now).text, "Publish the docs bundle · waiting on Bundle builder · working · re-check Nov 23");
  const done = ws({ workingAgentId: "sub-8", recheckAt: "2026-11-23T00:00:00.000Z" }, agents);
  assert.equal(liveLine(done, now).text, "Publish the docs bundle · re-check Nov 23");
  const inv = INVARIANTS.find(i => i.id === "a-waiting-task-names-its-blocker")!;
  assert.equal(inv.check(w, now), null);
  assert.equal(inv.check(done, now), null);
});
