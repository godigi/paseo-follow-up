import test from "node:test";
import assert from "node:assert/strict";
import { Github } from "../server/github";
import { followUpEvents } from "../server/inbox";
import { heldMerges, needsYou } from "../shared/attention";
import { newEntry, prEndEvent, reduce } from "../shared/inbox";
import { reviewersMissing, setHandedBackPrs, setNoReviewRepos, whoMerges } from "../shared/pr-workflow";
import { emptyReviewerConfig, setReviewerConfig } from "../shared/reviewers";
import { INVARIANTS } from "../shared/status-invariants";
import { clock, pr, snapshot, workspace } from "./fixtures";
import type { Pr } from "../shared/model";

/**
 * 2026-12-02: the developer's Needs you showed "#N is ready to merge" with a Merge button for PRs on a registry
 * repository only its bot and maintainers can merge. Invariant a-pr-you-cant-merge-never-asks-you: a PR in a
 * repository where the developer's GitHub permission is below WRITE is never a merge or add-reviewers ask. It waits on
 * the repository's maintainers, its merge flags nobody, and it still wakes "until this PR merges" snoozes.
 */
const reviewers = () => ({ author: "agent-author", requested: [] as string[], teams: [] as string[], reviewed: [] as string[], complete: true });
const outside = (patch: Partial<NonNullable<Pr["snapshot"]>> = {}) => pr({ repo: "acme/registry", key: "acme/registry#1", snapshot: snapshot({ reviewers: reviewers(), prWorkflow: "github", mergeStateStatus: "CLEAN", maintainersMerge: true, ...patch }), registeredAgentId: "main-agent" });
const asks = (w: ReturnType<typeof workspace>) => [...needsYou(w, clock).map(i => i.kind), ...followUpEvents({ version: 1, workspaces: [w] } as never, true).map(e => e.event.type)];
function fresh(t: { after: (fn: () => void) => void }) {
  setNoReviewRepos([]); setHandedBackPrs([]);
  setReviewerConfig({ ...emptyReviewerConfig(), repos: { "acme/registry": [{ login: "reviewer", name: "Reviewer" }] } });
  t.after(() => { setNoReviewRepos([]); setReviewerConfig(emptyReviewerConfig()); });
}

test("a-pr-you-cant-merge-never-asks-you: no merge, no add-reviewers, no held merge, no 'No reviewers'", t => {
  fresh(t);
  const mine = outside({ maintainersMerge: undefined });
  assert.deepEqual(asks(workspace({ mainAgentId: "main-agent", prs: [mine] })), ["merge", "reviewers"], "where the developer can merge, it asks (control)");
  const theirs = outside();
  assert.equal(whoMerges(theirs), "maintainers");
  assert.equal(whoMerges(mine), "developer");
  const w = workspace({ mainAgentId: "main-agent", prs: [theirs] });
  assert.deepEqual(asks(w), []);
  assert.deepEqual(heldMerges(w, clock), []);
  assert.equal(reviewersMissing(theirs), false);
  for (const inv of INVARIANTS.filter(i => i.id === "a-pr-you-cant-merge-never-asks-you")) assert.equal(inv.check(w, clock), null);
  assert.ok(INVARIANTS.some(i => i.id === "a-pr-you-cant-merge-never-asks-you"), "the invariant runs over the grid");
});

test("a-pr-you-cant-merge-never-asks-you: its merge flags nobody but still wakes a snooze", () => {
  const merged = outside({ state: "MERGED" });
  const ev = prEndEvent(merged)!;
  assert.equal(ev.merged, true);
  assert.equal(ev.quiet, true);
  assert.equal(reduce(newEntry("agent"), ev, new Date(clock).toISOString()).needs, null);
  assert.equal(prEndEvent(outside({ state: "MERGED", maintainersMerge: undefined }))!.quiet, undefined, "the developer's own repository still flags");
});

test("a-pr-you-cant-merge-never-asks-you: Github.observe reads viewerPermission in the query it already makes", async () => {
  const queries: string[] = [];
  const repository = (permission: string) => ({ defaultBranchRef: { name: "main" }, squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false, autoMergeAllowed: false, viewerDefaultMergeMethod: "SQUASH", mergeQueue: null, viewerPermission: permission,
    p0: { number: 1, title: "t", url: "u", state: "OPEN", headRefName: "a", headRefOid: "h", baseRefName: "main", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, autoMergeRequest: null, isInMergeQueue: false, baseRef: null, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } }, commits: { nodes: [] } } });
  for (const [permission, maintainers] of [["READ", true], ["TRIAGE", true], ["WRITE", undefined], ["MAINTAIN", undefined], ["ADMIN", undefined]] as const) {
    let calls = 0;
    const run = async (args: string[]) => { if (args[1] !== "graphql") return "[]"; calls++; queries.push(args.join(" ")); return JSON.stringify({ data: { repository: repository(permission) } }); };
    for (const workflow of ["github", "graphite"] as const) {
      const github = new Github(run, { observe: async () => new Map(), status: () => null } as never);
      github.workflow = async () => workflow;
      const s = (await github.observe([pr({ repo: "acme/registry", key: "acme/registry#1" })])).get("acme/registry#1")!.snapshot!;
      assert.equal(s.maintainersMerge, maintainers, `${permission} in ${workflow} mode`);
    }
    assert.equal(calls, 2, "one request per observe, no extra permission read");
  }
  assert.ok(queries.every(q => q.includes("viewerPermission")));
});

test("a-pr-you-cant-merge-never-asks-you: the workspace's live line says it waits on the maintainers, one phrase on every surface", async () => {
  const { liveLine } = await import("../shared/attention");
  const { maintainersWait, MAINTAINERS_FRAGMENT } = await import("../shared/pr-workflow");
  assert.equal(liveLine(workspace({ prs: [outside()] }), clock).text, "Waiting on acme/registry's maintainers");
  assert.equal(liveLine(workspace({ prs: [outside(), pr({ snapshot: snapshot({ prWorkflow: "github", mergeStateStatus: "CLEAN" }) })] }), clock).text, "Waiting on review and merges", "a PR the developer merges keeps the old line");
  assert.equal(maintainersWait(["acme/registry", "acme/other"]), "Waiting on the repositories' maintainers");
  assert.match(MAINTAINERS_FRAGMENT, /^Waits on maintainers$/);
});
