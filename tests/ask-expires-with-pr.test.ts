import { tempDir, testStore } from "./support/store-temp-dir";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { prState, prStates, RESOLVED, validateNeedsYou, type Brief, type NeedsYouCall, type NeedsYouRecord } from "../shared/brief";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import { sectionOf } from "../shared/inbox";
import type { Workspace } from "../shared/model";
import { violations } from "../shared/status-invariants";
import { Inbox, type AgentInfo, type Directory } from "../server/inbox";
import { clock, pr, snapshot, workspace } from "./fixtures";

const iso = (minutes = 0) => new Date(clock + minutes * 60_000).toISOString();
const agent: AgentInfo = { id: "main-agent", workspaceId: "workspace", parentAgentId: null, title: "Main", status: "idle",
  archivedAt: null, updatedAt: iso(), lastUserMessageAt: null, requiresAttention: false, attentionReason: null };
/** An ended PR carries GitHub's close time (`closedAt`, merges included): by default just after the fixture's needs_you call. */
const pull = (number = 12, state: "OPEN" | "MERGED" | "CLOSED" = "OPEN", error: string | null = null, closedAt: string | null = iso(1.5)) =>
  pr({ key: `example/app#${number}`, number, error, snapshot: snapshot({ title: "Add backoff", state, url: `https://github.com/example/app/pull/${number}`,
    ...(state === "OPEN" ? {} : { closedAt }) }) });
const ws = (...prs: Workspace["prs"]) => workspace({ title: "Billing retries", prs });
const action: NeedsYouCall = { ask: "Merge the backoff change", kind: "action", links: [{ label: "PR", pr: "example/app#12" }] };

/** Record links like the tool does and drive the worker's real turn end and PR observation paths. */
async function fixture(t: TestContext, call: NeedsYouCall, atCall: Workspace, options: {
  atEnd?: Workspace; closedFlags?: boolean; questionIds?: string[]; primed?: boolean; flagFinishes?: boolean;
} = {}) {
  setReviewerConfig(emptyReviewerConfig());
  const dir = await tempDir(t, "pr-asks-expire-");
  const directory: Directory = {
    async agents() { return [agent]; }, async workspaces() { return [{ id: "workspace", name: atCall.title }]; },
    async agent() { return agent; }, async tail() { return []; }, async clearAttention() {},
  };
  let now = clock + 60_000;
  let current = atCall;
  let record: NeedsYouRecord | null = null;
  const appended: Brief[] = [];
  const box = testStore(Inbox, dir, {
    enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: options.closedFlags ?? true }), directory,
    sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false },
    guard: async () => null, now: () => now,
    briefs: {
      async sink(_, brief) { appended.push(brief); }, async call() { return record; },
      async pr() { return prState(current, agent.id); }, async prs() { return prStates(current); },
    },
  });
  await box.store.mutate(s => {
    s.importedAt = iso(-10);
    if (options.primed !== false) { s.primedAt = iso(-10); s.notifiedAt = iso(-10); }
  });
  if (options.flagFinishes === false) {
    now -= 60_000;
    await box.apply([{ agentId: agent.id, event: { type: "turn_end", outcome: "completed", detail: "An unrelated earlier finish" } }]);
    now += 60_000;
    await box.act({ action: "set_finish_flags", agentIds: [agent.id], value: false });
  }
  await box.turnStarted(agent, "t1");
  record = { at: now, turnId: "t1", questionIds: options.questionIds, call: validateNeedsYou(call, key => {
    const match = current.prs.find(p => p.key === key);
    if (!match) throw new Error("Unregistered PR");
    return match.key;
  }) };
  now += 30_000;
  current = options.atEnd ?? current;
  await box.turnEnded(agent, { kind: "completed" }, "t1");
  const entry = async () => (await box.store.snapshot()).entries[agent.id]!;
  return {
    box, appended, entry,
    async observe(...workspaces: Workspace[]) {
      now += 60_000;
      current = workspaces[0];
      await box.observeFollowUp({ version: 1, workspaces } as never);
      return entry();
    },
  };
}

test("only the expired ask's finish goes away; the merge notice still flags normally", async t => {
  const f = await fixture(t, action, ws(pull()));
  assert.equal((await f.entry()).brief?.state, "open");
  const e = await f.observe(ws(pull(12, "MERGED")));
  assert.equal(e.brief?.state, "superseded");
  assert.equal(e.brief?.outcome, RESOLVED.factEnded);
  assert.equal(f.appended.at(-1)?.id, f.appended[0]?.id);
  assert.deepEqual(e.needs?.reasons.map(r => r.reason), ["pr_merged"]);
  assert.equal(sectionOf((await f.box.list()).rows[0], clock), "needs", "upstream merge-notice grouping still applies");
});

test("expiring an unflagged ask preserves an unrelated finish", async t => {
  const f = await fixture(t, action, ws(pull()), { flagFinishes: false, closedFlags: false });
  assert.equal((await f.entry()).brief?.flagged, false);
  const e = await f.observe(ws(pull(12, "MERGED")));
  assert.equal(e.brief?.state, "superseded");
  assert.equal(e.needs?.reasons[0]?.detail, "An unrelated earlier finish");
});

test("a review links its PR; a link that is no PR neither blocks nor expires the ask", async t => {
  const docs = { label: "Design notes", url: "https://docs.example.invalid/backoff" };
  const f = await fixture(t, { ask: "Review the backoff change", kind: "review", links: [{ label: "PR", pr: "example/app#12" }, docs] }, ws(pull()));
  assert.equal((await f.observe(ws(pull(12, "CLOSED")))).brief?.state, "superseded");
  const urlOnly = await fixture(t, { ask: "Review the linked notes", kind: "review", links: [docs] }, ws(pull()));
  assert.equal((await urlOnly.observe(ws(pull(12, "MERGED")))).brief?.state, "open");
});

test("several linked PRs wait for every one to be read and ended", async t => {
  const mixed: NeedsYouCall = { ...action, links: [...action.links!, { label: "Companion", pr: "example/app#13" }] };
  const f = await fixture(t, mixed, ws(pull(), pull(13)), { closedFlags: false });
  const first = pull(12, "MERGED");
  assert.equal((await f.observe(ws(first))).brief?.state, "open");
  assert.equal((await f.observe(ws(first, pull(13)))).brief?.state, "open");
  const otherEnded = pull(13, "CLOSED");
  assert.equal((await f.observe(ws(first, otherEnded), workspace({
    id: "linked-workspace", mainAgentId: "other-agent", prs: [pull(13, "CLOSED", "Read timed out")],
  }))).brief?.state, "open", "a conflicting unread copy keeps the ask");
  const e = await f.observe(ws(first, otherEnded));
  assert.equal(e.brief?.state, "superseded");
  assert.equal(e.needs, null);
});

test("the saved reference survives an unreadable snapshot both at the call and at turn end", async t => {
  const unread = ws(pull(12, "OPEN", "Read timed out"));
  for (const atEnd of [unread, ws(pull())]) {
    const f = await fixture(t, action, unread, { atEnd });
    assert.equal((await f.entry()).brief?.factsPr, atEnd === unread ? null : "example/app#12");
    assert.equal((await f.observe(unread)).brief?.state, "open");
    assert.equal((await f.observe(ws(pull()))).brief?.state, "open");
    assert.equal((await f.observe(ws(pull(12, "MERGED")))).brief?.state, "superseded");
  }
});

test("a PR ending between the call and turn end expires on the next observation, including priming", async t => {
  const closed = ws(pull(12, "CLOSED"));
  const f = await fixture(t, action, ws(pull()), { atEnd: closed, primed: false });
  assert.equal((await f.entry()).brief?.factsPr, null);
  const e = await f.observe(closed);
  assert.equal(e.brief?.state, "superseded");
  assert.equal(e.needs, null);
});

test("unlinked asks, decisions and tracked questions stay open", async t => {
  const cases: [NeedsYouCall, string[]?][] = [
    [{ ask: "Review the proposal", kind: "review" }],
    [{ ask: "Backport the patch?", kind: "decision", links: action.links }],
    [action, ["Q1"]],
  ];
  for (const [call, questionIds] of cases) {
    const f = await fixture(t, call, ws(pull()), { questionIds });
    const e = await f.observe(ws(pull(12, "MERGED")));
    assert.equal(e.brief?.state, "open", call.ask);
    assert.ok(e.needs?.reasons.some(r => r.reason === "finished"), call.ask);
  }
  assert.deepEqual(violations(ws(pull(12, "MERGED")), clock).filter(v => v.id === "pr-linked-asks-expire"), []);
});

test("an ask about PRs that had already ended stays; one ending after the call closes it", async t => {
  const before = iso(0.5);
  const merged = await fixture(t, { ask: "Check production after #12", kind: "action", links: action.links }, ws(pull(12, "MERGED", null, before)));
  assert.equal((await merged.observe(ws(pull(12, "MERGED", null, before)))).brief?.state, "open", "merged before the call");
  const closed = await fixture(t, { ask: "Review why #12 was closed", kind: "review", links: action.links }, ws(pull(12, "CLOSED", null, before)));
  assert.equal((await closed.observe(ws(pull(12, "CLOSED", null, before)))).brief?.state, "open", "closed before the call");
  const unknown = await fixture(t, action, ws(pull()));
  assert.equal((await unknown.observe(ws(pull(12, "MERGED", null, null)))).brief?.state, "open", "no time from GitHub yet");
  const both: NeedsYouCall = { ...action, links: [...action.links!, { label: "Follow-up", pr: "example/app#13" }] };
  const after = await fixture(t, both, ws(pull(12, "MERGED", null, before), pull(13)));
  assert.equal((await after.observe(ws(pull(12, "MERGED", null, before), pull(13, "MERGED")))).brief?.state, "superseded",
    "one ended before the call, the other after");
  assert.deepEqual(violations(ws(pull(12, "MERGED", null, before)), clock).filter(v => v.id === "pr-linked-asks-expire"), []);
});
