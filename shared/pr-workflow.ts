import { z } from "zod";
import { noReviewers, REPO, repoKey } from "./reviewers";
import type { Pr } from "./model";

/**
 * How a repository ships PRs. "auto" picks Graphite only where Graphite is actually set up (the CLI on PATH, its
 * sign-in, and the repository initialised with `gt`); everywhere else it is plain GitHub, which is a full mode:
 * readiness, merge, auto-merge and base-branch stacks all come from GitHub itself.
 */
export const PR_WORKFLOWS = ["auto", "graphite", "github"] as const;
export type PrWorkflowSetting = typeof PR_WORKFLOWS[number];
export type PrWorkflow = Exclude<PrWorkflowSetting, "auto">;
export const prWorkflowSettingSchema = z.enum(PR_WORKFLOWS);
export const prWorkflowSchema = z.enum(["graphite", "github"]);

/** The same plain words Settings and onboarding show. The github hint never mentions Graphite. */
export const PR_WORKFLOW_LABELS: Record<PrWorkflowSetting, { label: string; hint: string }> = {
  auto: { label: "Auto", hint: "Works it out per repository from what's installed and how the repository is set up." },
  graphite: { label: "Graphite", hint: "Merge, merge when ready and stack readiness through Graphite. Needs the gt CLI signed in on this machine." },
  github: { label: "GitHub", hint: "Readiness, merge and auto-merge straight from GitHub. Stacks follow each PR's base branch." },
};
export const workflowName = (w: PrWorkflow) => w === "graphite" ? "Graphite" : "GitHub";

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = typeof MERGE_METHODS[number];
export const mergeMethodSchema = z.enum(MERGE_METHODS);
export const MERGE_METHOD_SHORT: Record<MergeMethod, string> = { squash: "Squash", merge: "Merge commit", rebase: "Rebase" };
export const MERGE_METHOD_LABELS: Record<MergeMethod, string> = { squash: "Squash and merge", merge: "Merge commit", rebase: "Rebase and merge" };

/**
 * How agents address review comments: Follow-up's built-in steps (read unresolved threads with gh, fix, push, reply
 * and resolve), or a named skill or slash command such as `/fix-pr`.
 */
export const reviewFixSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("builtin") }),
  z.object({ kind: z.literal("command"), command: z.string().trim().regex(/^\/?[\w:.-]{1,80}$/, "Use a skill or command name such as /fix-pr.") }),
]);
export type ReviewFix = z.infer<typeof reviewFixSchema>;
export const BUILTIN_REVIEW_FIX: ReviewFix = { kind: "builtin" };
export const commandName = (fix: ReviewFix): string | null => fix.kind === "command" ? (fix.command.startsWith("/") ? fix.command : `/${fix.command}`) : null;

/**
 * What agents do with review comments (review-comment-wording-follows-the-setting): "reply" (the default, today's
 * behaviour) fixes, pushes, then replies to and resolves the threads it addressed; "fix" pushes the fix and leaves every
 * GitHub comment and thread to people, so no repair, hook or batch text asks for one; "off" sends no review-comment
 * repairs at all (the threads still show on the PR). With a custom command and "fix", a team's command can open a PR
 * against the feature branch instead.
 */
export const REVIEW_COMMENTS = ["reply", "fix", "off"] as const;
export type ReviewComments = typeof REVIEW_COMMENTS[number];
export const reviewCommentsSchema = z.enum(REVIEW_COMMENTS);
export const REVIEW_COMMENTS_LABELS: Record<ReviewComments, { label: string; hint: string }> = {
  reply: { label: "Fix and reply", hint: "Agents fix, push, then answer and close the threads they addressed on GitHub." },
  fix: { label: "Fix only", hint: "Agents push the fix. People write every GitHub comment and close threads." },
  off: { label: "Off", hint: "Follow-up sends no review-comment repairs. Threads still show on the PR." },
};
/** The words that would have an agent post or close a thread on GitHub; none may reach an agent under "fix". */
export const THREAD_REPLY_WORDS = /reply\/resolve|reply to each|reply and resolve|resolve (it|the|addressed)|unresolved|replies? to (the |each )?thread/i;
/** What a "fix" agent is told instead, in words that don't name a reply (one home: shared/agent-text.mjs). */
export { FIX_ONLY_LINE } from "./agent-text.mjs";

/**
 * Who reviews and merges a repository's PRs. "team" (the default): the developer adds reviewers and merges, so
 * Follow-up asks for both. "none": the agent reviews and merges its own PRs once checks pass, so Follow-up never asks.
 */
export const REVIEW_MODES = ["team", "none"] as const;
export type ReviewMode = typeof REVIEW_MODES[number];
export const reviewModeSchema = z.enum(REVIEW_MODES);
/** One sentence per mode, said the same way everywhere: Settings, its menu and the undo bar. */
export const REVIEW_MODE_LABELS: Record<ReviewMode, { label: string; hint: string }> = {
  team: { label: "Team review", hint: "Follow-up asks you to add reviewers and to merge." },
  none: { label: "No review", hint: "The agent merges its own PRs once checks pass." },
};

/**
 * A repository's deploy check (Cloud Run): which production services to read and how their images name the commit
 * they were built from. Host settings only, never in the code (invariant public-code-carries-no-host-identifiers):
 * an agent sets it with set_pr_workflow. A repository without one has no deploy check.
 */
const word = /^[a-z][a-z0-9-]*[a-z0-9]$/;
export const deployConfigSchema = z.strictObject({
  /** The GCP project the production services run in. */
  gcpProject: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "A GCP project ID, such as acme-prod."),
  /** The label every production service carries, as key=value (gcloud --filter metadata.labels.<key>=<value>). */
  serviceLabel: z.string().regex(/^[a-z][a-z0-9_-]*=[a-z0-9_-]+$/, "A label as key=value, such as rollout-group=app."),
  /** Service names are <servicePrefix><role>-…; every role must have a ready service. */
  servicePrefix: z.string().regex(/^[a-z][a-z0-9-]*-$/, "A service name prefix ending in a hyphen, such as acme-service-app-."),
  roles: z.array(z.string().regex(word)).min(1).max(20),
  /** Artifact Registry host and repository path: <registry>/<imagePath>/<image>@sha256:… */
  registry: z.string().regex(/^[a-z0-9-]+-docker\.pkg\.dev$/, "An Artifact Registry host, such as us-central1-docker.pkg.dev."),
  imagePath: z.string().regex(/^[a-z][a-z0-9-]*\/[a-z][a-z0-9_-]*$/, "project/repository, such as acme-prod/acme-docker."),
  images: z.array(z.string().regex(word)).min(1).max(20),
  /** An env var the image bakes its commit into, besides the OCI revision label and GIT_SHA. */
  buildShaEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
});
export type DeployConfig = z.infer<typeof deployConfigSchema>;

export const repoWorkflowSchema = z.object({
  workflow: prWorkflowSettingSchema.optional(),
  mergeMethod: mergeMethodSchema.optional(),
  reviewFix: reviewFixSchema.optional(),
  reviewComments: reviewCommentsSchema.optional(),
  review: reviewModeSchema.optional(),
  deploy: deployConfigSchema.optional(),
});
export type RepoWorkflow = z.infer<typeof repoWorkflowSchema>;
/** `plugin-data/follow-up/pr-workflow.json`. Missing fields are the defaults. */
export const prWorkflowConfigSchema = z.object({
  version: z.literal(1).default(1),
  default: prWorkflowSettingSchema.default("auto"),
  reviewFix: reviewFixSchema.default(BUILTIN_REVIEW_FIX),
  /** Missing (every config saved before it existed): "reply", today's behaviour. */
  reviewComments: reviewCommentsSchema.default("reply"),
  repos: z.record(z.string(), repoWorkflowSchema).default({}),
  /** The one-time review-fix seed ran (see server/pr-workflow.ts). */
  migratedAt: z.string().optional(),
});
export type PrWorkflowConfig = z.infer<typeof prWorkflowConfigSchema>;
export const emptyPrWorkflowConfig = (): PrWorkflowConfig => prWorkflowConfigSchema.parse({});

/** What the machine and the repository say, gathered without running gt. */
export type Detection = { gtInstalled: boolean; signedIn: boolean; path: string | null; initialised: boolean };
export function detect(d: Detection): { workflow: PrWorkflow; reason: string } {
  if (!d.gtInstalled) return { workflow: "github", reason: "Using GitHub. Graphite isn’t set up on this machine." };
  if (!d.signedIn) return { workflow: "github", reason: "Using GitHub. Graphite isn’t set up on this machine." };
  if (!d.path) return { workflow: "github", reason: "No local checkout to check; using GitHub" };
  if (!d.initialised) return { workflow: "github", reason: "Using GitHub. This repository isn’t set up for Graphite." };
  return { workflow: "graphite", reason: "Using Graphite. The gt CLI is signed in and this repository is initialised." };
}

export function repoSetting(config: PrWorkflowConfig, repo: string): { setting: PrWorkflowSetting; inherits: boolean } {
  const own = config.repos[repoKey(repo)]?.workflow;
  return own ? { setting: own, inherits: false } : { setting: config.default, inherits: true };
}
export function resolveWorkflow(setting: PrWorkflowSetting, detected: PrWorkflow): PrWorkflow {
  return setting === "auto" ? detected : setting;
}
/** Repositories set to No review, from a saved config (keys are already lower-case owner/name). */
export const noReviewRepos = (config: Pick<PrWorkflowConfig, "repos">): string[] => Object.entries(config.repos).filter(([, r]) => r.review === "none").map(([repo]) => repo).sort();

/**
 * The repositories set to No review in this process. The server fills it from pr-workflow.json before the first
 * engine tick and on every save; the client fills it from `follow.reviewers-config`. Hot paths read it through
 * `agentMerges`: a set lookup, nothing more.
 */
let noReview: ReadonlySet<string> = new Set();
let noReviewVersion = 0;
const noReviewListeners = new Set<() => void>();
export function setNoReviewRepos(repos: Iterable<string>): void {
  const next = new Set([...repos].map(repoKey));
  if (next.size === noReview.size && [...next].every(r => noReview.has(r))) return;
  noReview = next; noReviewVersion++;
  for (const l of noReviewListeners) l();
}
/** For the client: re-render what computed Needs you when the set changes (useSyncExternalStore). */
export function onNoReviewRepos(listener: () => void): () => void { noReviewListeners.add(listener); return () => { noReviewListeners.delete(listener); }; }
export const noReviewReposVersion = () => noReviewVersion;
export const noReviewRepoList = (): string[] => [...noReview].sort();
export const repoReview = (repo: string): ReviewMode => noReview.has(repoKey(repo)) ? "none" : "team";
/**
 * Whether the agent merges this PR itself, so Follow-up never asks the developer to add reviewers or merge it and its
 * merge flags nobody. The PR's own register_pr answer wins (false hands a merge back even in a No review repository);
 * otherwise the repository's review mode decides. The ONE reader of `pr.agentMerges`: every consumer goes through it
 * (tests/review-mode.test.ts scans for direct reads). Invariant a-no-review-repo-never-asks-for-review-or-merge.
 */
export function agentMerges(pr: { repo: string; agentMerges?: boolean }): boolean {
  return pr.agentMerges ?? noReview.has(repoKey(pr.repo));
}
/**
 * Who merges this PR. `maintainers`: the developer's GitHub permission in its repository is below WRITE
 * (`snapshot.maintainersMerge`), so neither they nor their agent can, whatever the review mode or register_pr says.
 * `agent`: `agentMerges`. Else `developer`, the only one Follow-up asks to add reviewers or merge.
 * Invariant a-pr-you-cant-merge-never-asks-you.
 */
export type Merger = "developer" | "agent" | "maintainers";
export function whoMerges(pr: { repo: string; agentMerges?: boolean; snapshot?: { maintainersMerge?: boolean } | null }): Merger {
  if (pr.snapshot?.maintainersMerge) return "maintainers";
  return agentMerges(pr) ? "agent" : "developer";
}
/** What a PR only its repository's maintainers can merge says in its sheet and to agents (merge plans); the sheet shows the repository just above it. */
export const maintainersLine = (repo: string): string => `Waits on ${repo}'s maintainers. Your GitHub access there can't merge it.`;
/** The PR row's fragment for it, the same words as the sheet and the header. */
export const MAINTAINERS_FRAGMENT = "Waits on maintainers";
/** The workspace's live line when every open PR waits on its maintainers: "Waiting on acme/registry's maintainers". */
export const maintainersWait = (repos: readonly string[]): string => { const all = [...new Set(repos.map(repoKey))]; return all.length === 1 ? `Waiting on ${repos.find(r => repoKey(r) === all[0])}'s maintainers` : "Waiting on the repositories' maintainers"; };
/** Whether Follow-up may ask the developer to add reviewers or merge this PR, and whether its merge flags them. */
export const developerMerges = (pr: Parameters<typeof whoMerges>[0]): boolean => whoMerges(pr) === "developer";
/** A PR in a No review repository whose register_pr said agentMerges false: Follow-up still asks about it. */
export const handsMergeBack = (pr: { repo: string; agentMerges?: boolean }): boolean => !agentMerges(pr) && noReview.has(repoKey(pr.repo));

/**
 * The PRs that hand their merge back (`handsMergeBack`), for the client: it sees inbox rows by PR key, not the PRs, so
 * `agentMergesKey` needs them to keep "false wins". The client fills this from every inbox read.
 */
let handedBack: ReadonlySet<string> = new Set();
export function setHandedBackPrs(keys: Iterable<string>): void {
  const next = new Set(keys);
  if (next.size === handedBack.size && [...next].every(k => handedBack.has(k))) return;
  handedBack = next; noReviewVersion++;
  for (const l of noReviewListeners) l();
}
/**
 * `agentMerges` for a PR known only by its key ("owner/name#123"): an inbox reason or a brief. The same rule, so an
 * add-reviewers ask leaves every client surface the moment the repository flips to No review, before the daemon's next
 * tick withdraws it, and comes back on Undo.
 */
export function agentMergesKey(prKey: string): boolean {
  const hash = prKey.lastIndexOf("#");
  return hash > 0 && !handedBack.has(prKey) && noReview.has(repoKey(prKey.slice(0, hash)));
}

/**
 * Whether a PR's "No reviewers" shows (the panel's PR rows, the PR sheet): an open PR without reviewers that someone
 * will be asked to review. A PR the agent merges itself never will, so the fragment would be noise there.
 * Surfaces read this, never `noReviewers` directly (tests/review-mode.test.ts).
 */
export const reviewersMissing = (pr: Pr): boolean => developerMerges(pr) && noReviewers(pr);

export const reviewFixFor = (config: PrWorkflowConfig, repo: string | null): ReviewFix => (repo && config.repos[repoKey(repo)]?.reviewFix) || config.reviewFix;
export const reviewCommentsFor = (config: Pick<PrWorkflowConfig, "reviewComments" | "repos">, repo: string | null): ReviewComments => (repo && config.repos[repoKey(repo)]?.reviewComments) || config.reviewComments || "reply";
/**
 * One workspace's hook text covers every repository it touches: all off says nothing of review comments, any "fix"
 * repository keeps every reply out (a reply in the wrong repository is the harm), otherwise "reply".
 */
export function workspaceReviewComments(each: readonly ReviewComments[]): ReviewComments {
  if (each.length && each.every(r => r === "off")) return "off";
  return each.includes("fix") ? "fix" : "reply";
}

export const repoWorkflowViewSchema = z.object({
  repo: z.string(), setting: prWorkflowSettingSchema, detected: prWorkflowSchema, effective: prWorkflowSchema, reason: z.string(),
  path: z.string().nullable(), inherits: z.boolean(),
  mergeMethod: mergeMethodSchema.nullable(), reviewFix: reviewFixSchema.nullable(),
  /** Set here; null uses the default. */
  reviewComments: reviewCommentsSchema.nullable().default(null),
  review: reviewModeSchema.default("team"),
  /** The deploy check, when this machine has one for the repository (Settings shows the project, agents the whole config). */
  deploy: deployConfigSchema.nullable().default(null),
  /** What GitHub allows here, from the newest PR Follow-up read in this repository; null until it has read one. */
  github: z.object({ methods: z.array(mergeMethodSchema), preferred: mergeMethodSchema.nullable(), autoMerge: z.boolean(), mergeQueue: z.boolean() }).nullable().default(null),
  /** Whether the developer's GitHub access can merge here (WRITE or above), from the newest PR Follow-up read in this
   * repository; false: its maintainers merge (`whoMerges`), so nothing here asks for a merge or reviewers. Null until read. */
  canMerge: z.boolean().nullable().default(null),
});
export type RepoWorkflowView = z.infer<typeof repoWorkflowViewSchema>;
export const prWorkflowViewSchema = z.object({
  gt: z.object({ installed: z.boolean(), signedIn: z.boolean() }),
  default: prWorkflowSettingSchema,
  reviewFix: reviewFixSchema,
  reviewComments: reviewCommentsSchema.default("reply"),
  repos: z.array(repoWorkflowViewSchema),
});
export type PrWorkflowView = z.infer<typeof prWorkflowViewSchema>;
export const setPrWorkflowInputSchema = z.strictObject({
  repo: z.string().regex(REPO).optional(),
  setting: prWorkflowSettingSchema.nullable().optional(),
  default: prWorkflowSettingSchema.optional(),
  mergeMethod: mergeMethodSchema.nullable().optional(),
  reviewFix: reviewFixSchema.nullable().optional(),
  /** Without repo: the default. With repo: that repository; null uses the default. */
  reviewComments: reviewCommentsSchema.nullable().optional(),
  /** null: back to the default, Team review. */
  review: reviewModeSchema.nullable().optional(),
  /** The repository's deploy check; null removes it. */
  deploy: deployConfigSchema.nullable().optional(),
});

/** Settings' line for the default: "Auto · GitHub in 5 repositories, Graphite in 3". */
export function shippingSummary(view: Pick<PrWorkflowView, "default" | "repos">): string {
  const counts = (["github", "graphite"] as const).map(w => [w, view.repos.filter(r => r.effective === w).length] as const).filter(([, n]) => n > 0);
  const lead = PR_WORKFLOW_LABELS[view.default].label;
  if (!counts.length) return lead;
  if (counts.length === 1) return `${lead} · ${workflowName(counts[0][0])} everywhere`;
  return `${lead} · ${counts.map(([w, n]) => `${workflowName(w)} in ${n}`).join(", ")}`;
}
/** One repository's folded line: "GitHub · Auto", "Graphite · set here", plus a merge method chosen here. */
export function repoShippingSummary(row: RepoWorkflowView): string {
  // What was set here comes before "Auto", so a phone's truncation cuts the least useful part.
  const method = row.mergeMethod && row.effective === "github" ? MERGE_METHOD_SHORT[row.mergeMethod] : "";
  const review = row.review === "none" ? REVIEW_MODE_LABELS.none.label : "";
  const comments = row.reviewComments && row.reviewComments !== "reply" ? (row.reviewComments === "off" ? "Review comments off" : "Fix only") : "";
  return [workflowName(row.effective), method, review, comments, row.inherits ? (row.setting === "auto" ? "Auto" : "default") : "set here"].filter(Boolean).join(" · ");
}
/** "3 GitHub · 2 Graphite · 1 set here". */
export function reposShippingSummary(rows: readonly RepoWorkflowView[]): string {
  const gh = rows.filter(r => r.effective === "github").length, gt = rows.length - gh, own = rows.filter(r => !r.inherits || r.mergeMethod || r.reviewFix || r.reviewComments || r.review === "none").length;
  return [gh ? `${gh} GitHub` : "", gt ? `${gt} Graphite` : "", own ? `${own} set here` : ""].filter(Boolean).join(" · ") || "None yet";
}
export const reviewFixLabel = (fix: ReviewFix) => fix.kind === "builtin" ? "Built-in steps" : commandName(fix)!;

/** What an agent's instructions depend on: the workspace's workflow and its review-fix command (null: built-in). */
export type AgentWorkflow = { mode: PrWorkflow; reviewFix: string | null; noReview?: boolean; /** Absent: "reply". */ reviewComments?: ReviewComments };

/**
 * What setup's per-repository select writes. "Auto" while the default is Auto means inherit (null), as Settings'
 * "Default" does, so going Graphite → Auto doesn't leave the repository pinned.
 */
export function setupWrite(view: Pick<PrWorkflowView, "default">, repo: string, choice: PrWorkflowSetting): { repo: string; setting: PrWorkflowSetting | null } {
  return { repo, setting: choice === "auto" && view.default === "auto" ? null : choice };
}
/** Setup's select value: an inheriting repository under an Auto default shows Auto. */
export const setupValue = (view: Pick<PrWorkflowView, "default">, row: Pick<RepoWorkflowView, "inherits" | "setting">): PrWorkflowSetting => row.inherits ? view.default : row.setting;
