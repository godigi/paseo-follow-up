import { tempDir, testStore } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { askExpiryPrs, prStates, RESOLVED, type Brief, type NeedsYouCall } from "../shared/brief";
import { flagHeadline } from "../shared/headline";
import { needsYou } from "../shared/attention";
import { buildHome } from "../shared/home";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import type { InboxRow } from "../shared/inbox";
import type { Workspace } from "../shared/model";
import { expiredAskViolations, violations } from "../shared/status-invariants";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { clock, pr, snapshot, workspace } from "./fixtures";

/**
 * an-ask-expires-with-its-pr: an agent ended its turn with an ask about its pull request ("Merge #12"), the pull request
 * merged, and Needs you still asked for the merge. Only Follow-up's own PR cards closed with their fact
 * (`fact_ended`); an agent's own brief never looked at its PR again.
 */
const iso = (m = 0) => new Date(clock + m * 60_000).toISOString();
const agent: AgentInfo = { id: "main-agent", workspaceId: "workspace", parentAgentId: null, title: "Main", status: "idle", archivedAt: null, updatedAt: iso(), lastUserMessageAt: null, requiresAttention: false, attentionReason: null };
const open = (number = 12, patch = {}) => pr({ key: `example/app#${number}`, number, snapshot: snapshot({ title: "Add backoff" }), ...patch });
const ended = (state: "MERGED" | "CLOSED", number = 12, patch = {}) => open(number, { snapshot: snapshot({ title: "Add backoff", state }), ...patch });
const merge: NeedsYouCall = { ask: "Merge the backoff change", kind: "action", links: [{ label: "PR", pr: "example/app#12" }] };

async function inbox(t: TestContext, call: NeedsYouCall, before: Workspace, options: { closedFlags?: boolean; questionIds?: string[]; atCall?: Workspace } = {}) {
  setReviewerConfig(emptyReviewerConfig());
  const dir = await tempDir(t, "ask-expires-");
  const directory: Directory = { async agents() { return [agent]; }, async workspaces() { return [{ id: "workspace", name: "Billing retries" }]; }, async agent(id) { return id === agent.id ? agent : null; }, async tail() { return []; }, async clearAttention() {} };
  const appended: Brief[] = [];
  let now = clock + 60_000;
  const box: Inbox = testStore(Inbox, dir, {
    enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: options.closedFlags ?? true }), directory,
    sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
    guard: async () => null, graceMs: 5, now: () => now,
    briefs: {
      async sink(_, b) { appended.push(b); },
      async call() { return { at: clock + 60_000, turnId: "t1", call, questionIds: options.questionIds, expiryPrs: askExpiryPrs(call, options.atCall ?? before, agent.id) }; },
      async pr() { return prStates(before).at(-1) ?? null; },
      async prs() { return prStates(before); },
      async workspaceId() { return "workspace"; },
    },
  });
  await box.store.mutate(s => { s.importedAt = iso(-10); s.lastSeen = iso(-5); s.primedAt = iso(-10); s.notifiedAt = iso(-10); });
  await box.turnEnded({ id: agent.id, workspaceId: "workspace", parentAgentId: null }, { kind: "completed" }, "t1");
  return {
    appended,
    async observe(w: Workspace) { now += 60_000; await box.observeFollowUp({ version: 1, workspaces: [w] } as never); return (await box.store.snapshot()).entries[agent.id]!; },
  };
}
const ws = (...prs: Workspace["prs"]) => workspace({ title: "Billing retries", prs });
const row = (e: { needs: InboxRow["needs"]; brief?: Brief | null }): InboxRow => ({ agentId: agent.id, workspaceId: "workspace", title: "Main", workspaceTitle: "Billing retries", multiRoot: false, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: iso(), needs: e.needs, brief: e.brief ?? null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true } as InboxRow);

test("an action about a PR is history once that PR merges: the merge is the row's news, not the ask", async t => {
  const s = await inbox(t, merge, ws(open()));
  assert.equal((await s.observe(ws(open()))).brief?.state, "open", "asked while the PR is open");
  const merged = ws(ended("MERGED"));
  const e = await s.observe(merged);
  assert.equal(e.brief?.state, "superseded");
  assert.equal(e.brief?.outcome, RESOLVED.factEnded);
  assert.equal(s.appended.at(-1)?.state, "superseded", "the chat card is re-appended as history");
  assert.deepEqual(e.needs?.reasons.map(r => r.reason), ["pr_merged"], "the finish that carried the ask goes with it");
  assert.equal(flagHeadline(row(e), clock + 600_000, needsYou(merged, clock))?.key, "pr_merged");
  assert.deepEqual(expiredAskViolations([e], [merged]), []);
});

test("a review that links no PR is about the agent's own, and expires when it closes unmerged", async t => {
  const s = await inbox(t, { ask: "Review and merge the backoff change", kind: "review" }, ws(open()));
  const e = await s.observe(ws(ended("CLOSED")));
  assert.equal(e.brief?.state, "superseded");
  assert.deepEqual(e.needs?.reasons.map(r => r.reason), ["pr_closed"]);
});

test("a merge that flags nobody leaves nothing in Needs you, with PR-closed flags off too", async t => {
  for (const [patch, closedFlags] of [[{ agentMerges: true }, true], [{}, false]] as const) {
    const s = await inbox(t, merge, ws(open(12, patch)), { closedFlags });
    const e = await s.observe(ws(ended("MERGED", 12, patch)));
    assert.equal(e.needs, null);
    assert.equal(e.brief?.state, "superseded");
  }
});

test("an ask stays while it may still apply", async t => {
  const both: NeedsYouCall = { ...merge, links: [{ label: "First", pr: "example/app#12" }, { label: "Second", pr: "example/app#13" }] };
  const cases: [string, NeedsYouCall, Workspace, Workspace, { questionIds?: string[] }?][] = [
    ["the PR is still open", merge, ws(open()), ws(open())],
    ["another PR it links is still open", both, ws(open(), open(13)), ws(ended("MERGED"), open(13))],
    ["a PR it links is no longer tracked: unknown is not off", both, ws(open(), open(13)), ws(ended("MERGED"))],
    ["the PR couldn't be read", merge, ws(open()), ws(ended("MERGED", 12, { error: "gh timed out" }))],
    ["it links no PR", { ask: "Rotate the staging key", kind: "action" }, ws(open()), ws(ended("MERGED"))],
    ["it asked after the PR had merged", { ...merge, ask: "Check production after the merge" }, ws(ended("MERGED")), ws(ended("MERGED"))],
    ["a decision is still the developer's to make", { ask: "Backport the backoff change?", kind: "decision", links: merge.links }, ws(open()), ws(ended("MERGED"))],
    ["it points at a tracked question, which only an answer or a withdrawal closes", merge, ws(open()), ws(ended("MERGED")), { questionIds: ["Q1"] }],
  ];
  for (const [label, call, before, after, options] of cases) {
    const s = await inbox(t, call, before, options);
    const e = await s.observe(after);
    assert.equal(e.brief?.state, "open", label);
    assert.ok(e.needs?.reasons.some(r => r.reason === "finished"), label);
    assert.deepEqual(expiredAskViolations([e], [after]), [], label);
  }
});

test("URL PRs participate in expiry and never fall back to an unrelated own PR", async t => {
  const review = (url: string): NeedsYouCall => ({ ask: "Review the linked patch", kind: "review", links: [{ label: "PR", url }] });
  const untracked = await inbox(t, review("https://github.com/example/other/pull/13"), ws(open()));
  const kept = await untracked.observe(ws(ended("MERGED")));
  assert.equal(kept.brief?.factsPr, null, "the agent's own PR never supplies facts for this link");
  assert.equal(kept.brief?.state, "open");

  const byUrl = await inbox(t, review("https://github.com/EXAMPLE/app/pull/13/files#diff-abc"), ws(open(), open(13)));
  assert.equal((await byUrl.observe(ws(ended("MERGED"), open(13)))).brief?.state, "open");
  assert.equal((await byUrl.observe(ws(ended("MERGED"), ended("CLOSED", 13)))).brief?.state, "superseded");

  const mixed: NeedsYouCall = { ...merge, links: [...merge.links!, { label: "Companion", url: "https://app.graphite.com/github/pr/example/app/13" }] };
  const all = await inbox(t, mixed, ws(open(), open(13)));
  assert.equal((await all.observe(ws(ended("MERGED"), open(13)))).brief?.state, "open");
  assert.equal((await all.observe(ws(ended("MERGED"), ended("CLOSED", 13)))).brief?.state, "superseded");

  const missing = await inbox(t, mixed, ws(open()));
  assert.equal((await missing.observe(ws(ended("MERGED")))).brief?.state, "open");
});

test("a PR that ends between needs_you and turn end expires using its call-time identity", async t => {
  const alreadyEnded = ws(ended("MERGED"));
  const s = await inbox(t, merge, alreadyEnded, { atCall: ws(open()) });
  const e = await s.observe(alreadyEnded);
  assert.equal(e.brief?.factsPr, null, "there are no open-PR facts when the brief is made");
  assert.equal(e.brief?.state, "superseded");
});

test("a stored ask whose PR had already merged breaks the invariant", () => {
  const needs = { reasons: [{ reason: "finished" as const, at: iso(), detail: "Done", dedupeKey: "finished" }], since: iso() };
  const brief = { id: "brief:t1", state: "open", source: "agent", kind: "action", ask: merge.ask, questionIds: [], factsPr: "example/app#12", expiryPrs: ["example/app#12"], links: [], at: iso() } as unknown as Brief;
  assert.deepEqual(expiredAskViolations([{ agentId: agent.id, needs, brief }], [ws(ended("MERGED"))]).map(v => v.id), ["an-ask-expires-with-its-pr"]);
  for (const w of [ws(ended("MERGED")), ws(ended("CLOSED")), ws(open())])
    assert.deepEqual(violations(w, clock).filter(v => v.id === "an-ask-expires-with-its-pr"), []);
});

test("Home's row reads the agent's ask, never the PR title, beside an add-reviewers headline", () => {
  const w = ws(open());
  const needs = { reasons: [
    { reason: "reviewers" as const, at: iso(), detail: "#12", dedupeKey: "example/app#12:reviewers", prKey: "example/app#12" },
    { reason: "finished" as const, at: iso(), detail: "Done", dedupeKey: "finished" },
  ], since: iso() };
  const brief = { id: "brief:t1", state: "open", source: "agent", kind: "action", ask: "Rotate the staging key", questionIds: [], links: [], decisions: [], moves: [], facts: [], factsPr: null } as unknown as Brief;
  const r = row({ needs, brief });
  setReviewerConfig(emptyReviewerConfig());
  const items = [{ kind: "reviewers", key: "reviewers:example/app#12", prKey: "example/app#12", number: 12, title: "#12 has no reviewers", detail: "Add backoff", suggested: [] }] as never;
  assert.equal(flagHeadline(r, clock, items)?.line, "Rotate the staging key");
  const home = buildHome({ now: clock, rows: [r], tracked: [w], paseo: [] });
  assert.notEqual(home.byKey.get("agent:main-agent")?.line, "Add backoff");
});
