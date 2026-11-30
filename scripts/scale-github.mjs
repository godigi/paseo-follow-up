// The fixture `gh` behind scripts/fake-github.mjs for the realistic scale check: every PR a query names comes back with
// a live-sized body (reviews, review threads, ~25 checks, the base ref's open PRs), so a cold start reads all ~420 PRs
// the way the live worker does. Writes are refused; REST (branch rules) answers []. Synthetic data only.
export const scaleGh = (now = Date.now()) => `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] !== "api" || a[1] !== "graphql") { console.log("[]"); process.exit(0); }
const query = (a.find(x => x.startsWith("query=")) || "").slice(6);
const sha = n => Array.from({ length: 40 }, (_, k) => "0123456789abcdef"[(n * 31 + k * 17) % 16]).join("");
const checks = n => Array.from({ length: 25 }, (_, k) => k % 6 === 5 ? { context: "deploy/preview-" + k, state: "SUCCESS" } : { name: "ci / job " + k + " (node 22, shard " + (k % 4) + ")", status: "COMPLETED", conclusion: (n + epoch) % 5 === 0 && k === (2 + epoch) % 25 ? "FAILURE" : (n + epoch) % 7 === 0 && k === 3 ? "CANCELLED" : "SUCCESS" });
// SCALE_GH_STATES (scale-check --data-from): each PR answers in the state the copied data last saw.
const states = process.env.SCALE_GH_STATES ? JSON.parse(require("fs").readFileSync(process.env.SCALE_GH_STATES, "utf8")) : null;
// SCALE_GH_EPOCH (scale-check --cycles): a file holding the burst number; each burst moves some PRs' heads, checks and
// review threads, so the worker reads real PR and check updates.
const epoch = process.env.SCALE_GH_EPOCH ? Number(require("fs").readFileSync(process.env.SCALE_GH_EPOCH, "utf8")) || 0 : 0;
// NOW: the run's now, written into this script when the run makes it (scaleGh(now)): this script runs in the fake
// GitHub's process, which never sees the daemon's env, and a clock read per call moved every date on every read, so
// each read was a new review comment and every workspace's review repair went out. Every date below is an age from NOW
// (seed-dates-are-ages): a merged PR 20 days old, review comments 18.4 days, the ages the fixed dates ("2026-11-10T10:00",
// "2026-11-12") had at 2026-11-30 10:00 UTC, when the readings behind the peak budget were taken.
const NOW = ${Number(now)}; const DAY = 86400e3;
const stateOf = n => states?.[process.env.GH_REPO + "#" + n] ?? (n % 9 === 0 ? "MERGED" : "OPEN");
const node = n => ({
  number: n, title: "Synthetic change " + n + ": retry backoff for the billing ledger reconcile job", url: "https://github.com/" + process.env.GH_REPO + "/pull/" + n,
  state: stateOf(n), headRefOid: sha(n + ((n + epoch) % 4 === 0 ? epoch * 1000 : 0)), headRefName: "feat/synthetic-" + n, baseRefName: n % 3 === 0 ? "main" : "feat/synthetic-" + (n - 1),
  isDraft: false, mergeable: n % 7 === 0 ? "CONFLICTING" : "MERGEABLE", mergeStateStatus: n % 7 === 0 ? "DIRTY" : "BLOCKED", reviewDecision: n % 2 ? "APPROVED" : "REVIEW_REQUIRED",
  mergedAt: stateOf(n) === "MERGED" ? new Date(NOW - 20 * DAY).toISOString() : null, mergeCommit: stateOf(n) === "MERGED" ? { oid: sha(n + 1) } : null, isInMergeQueue: false, autoMergeRequest: null,
  author: { login: "fixture-dev" },
  reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [{ requestedReviewer: { __typename: "User", login: "reviewer-one" } }, { requestedReviewer: { __typename: "Team", slug: "platform" } }] },
  latestReviews: { pageInfo: { hasNextPage: false }, nodes: [{ state: "APPROVED", author: { __typename: "User", login: "reviewer-two" } }, { state: "COMMENTED", author: { __typename: "User", login: "reviewer-three" } }] },
  baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ["ci / job 0 (node 22, shard 0)", "ci / job 1 (node 22, shard 1)"] }, rules: { pageInfo: { hasNextPage: false }, nodes: [] },
    associatedPullRequests: { nodes: Array.from({ length: 20 }, (_, k) => ({ number: n - k - 1, headRefName: "feat/synthetic-" + (n - k - 1), state: "OPEN", headRepository: { nameWithOwner: process.env.GH_REPO } })) } },
  reviewThreads: { pageInfo: { hasNextPage: false }, nodes: Array.from({ length: 6 }, (_, k) => ({ id: "PRRT_" + sha(n * 10 + k).slice(0, 20), isResolved: k > 1, comments: { nodes: [{ updatedAt: new Date((NOW - 18.4 * DAY) + (k + epoch) * 3600e3).toISOString() }] } })) },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: checks(n) } } } }] },
});
const repository = { defaultBranchRef: { name: "main", branchProtectionRule: { requiredStatusCheckContexts: ["ci / job 0 (node 22, shard 0)"] }, rules: { pageInfo: { hasNextPage: false }, nodes: [] } },
  squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: false, autoMergeAllowed: true, viewerDefaultMergeMethod: "SQUASH", mergeQueue: null };
for (const m of query.matchAll(/(p\\d+):pullRequest\\(number:(\\d+)\\)/g)) repository[m[1]] = node(Number(m[2]));
console.log(JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4900, resetAt: new Date(Date.now() + 3600e3).toISOString() }, repository } }));
`;
