// Fictional workspaces in each state of Follow-up's chore cards (the Done check, stuck and capped repairs, asks only a
// person can move, pauses, a gone chat), shared by tests/plain-chore-words*.test.ts. Every agent sentence here is
// invented; `QUOTE` carries the terms Follow-up's own words no longer use, to prove quoted text is never rewritten.
import { interruptionHold } from "../../shared/status";
import type { Batch, Task, Workspace } from "../../shared/model";
import { clock, pr, snapshot, workspace } from "../fixtures";

export const ago = (ms: number) => new Date(clock - ms).toISOString();
export const QUOTE = "The main agent should declare Done after the batch and its delta review";

export const finishTask: Task = { key: "completion:workspace", kind: "completion", target: "workspace", title: "Verify the workspace is finished and declare Done", fingerprint: "f" };
export const conflictTask: Task = { key: "conflict:example/app#1", kind: "conflict", target: "example/app#1", title: "Resolve merge conflicts on example/app#1", fingerprint: "c1" };
export const reviewTask: Task = { key: "review:example/app#1", kind: "review", target: "example/app#1", title: "Address review feedback on example/app#1", fingerprint: "r1" };
export const choreTask: Task = { key: "obligation:rotate", kind: "obligation", target: "rotate", title: "Rotate the staging key", fingerprint: "o1" };

export const batch = (task: Task, state: Batch["state"], patch: Partial<Batch> = {}): Batch => ({
  id: `${task.kind}-${state}`, messageId: "m", attempts: 1, result: "", recipientAgentId: null, contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [],
  tasks: [{ ...task }], state, createdAt: ago(10 * 60_000), sentAt: state === "pending" ? null : ago(5 * 60_000), settledAt: null, ...patch,
});
/** A batch the agent answered with acknowledge_batch: settled, no refusal. */
export const answered = (task: Task, state: Batch["state"], result: string, patch: Partial<Batch> = {}) => batch(task, state, { result, settledAt: ago(60_000), ...patch });
export const refusal = (at: string) => ({ agentId: "other-agent", at, error: "Only the assigned agent can acknowledge this batch." });
export const refusedText = "Acknowledgment was refused for agent other-agent: Only the assigned agent can acknowledge this batch.";

export const merged = () => pr({ snapshot: snapshot({ state: "MERGED", mergeCommit: "merge", deployment: null }) });
export const base = (patch: Partial<Workspace> = {}) => workspace({ enable_auto_sends: true, prs: [pr()], ...patch });

export const CHORES = {
  finishQueued: () => base({ prs: [merged()], batches: [batch(finishTask, "pending")] }),
  finishSending: () => base({ prs: [merged()], batches: [batch(finishTask, "sending")] }),
  finishSent: () => base({ prs: [merged()], batches: [batch(finishTask, "sent")] }),
  finishUncertain: () => base({ prs: [merged()], batches: [batch(finishTask, "uncertain", { result: "Follow-up couldn't confirm the agent got it. Check the agent's chat, then retry." })] }),
  finishUncertainSpent: () => base({ prs: [merged()], batches: [batch(finishTask, "uncertain", { attempts: 3 })] }),
  finishBlocked: () => base({ prs: [merged()], batches: [answered(finishTask, "blocked", QUOTE)] }),
  finishBlockedSpent: () => base({ prs: [merged()], batches: [answered(finishTask, "blocked", QUOTE, { attempts: 3 })] }),
  finishRefused: () => base({ prs: [merged()], batches: [batch(finishTask, "blocked", { result: refusedText, acknowledgmentError: refusal(ago(60_000)) })] }),
  finishAnswered: () => base({ prs: [merged()], batches: [answered(finishTask, "completed", QUOTE, { doneCheckOutcome: "acknowledged" })], doneCheckResult: { batchId: "completion-completed", reason: QUOTE } }),
  finishSettledOld: () => base({ prs: [merged()], batches: [answered(finishTask, "completed", "Waiting on the copy review.")], doneCheckResult: { batchId: "completion-completed", reason: "Waiting on the copy review." } }),
  finishSettledSilent: () => base({ prs: [merged()], batches: [answered(finishTask, "completed", "The turn ended without an acknowledgment.", { unacknowledged: true })], doneCheckResult: { batchId: "completion-completed", reason: "" } }),
  repairBlocked: () => base({ batches: [answered(conflictTask, "blocked", QUOTE)] }),
  repairBlockedSilent: () => base({ batches: [answered(conflictTask, "blocked", "")] }),
  repairBlockedUnanswered: () => base({ batches: [batch(conflictTask, "blocked")] }),
  repairRefused: () => base({ batches: [batch(conflictTask, "blocked", { result: refusedText, acknowledgmentError: refusal(ago(60_000)) })] }),
  repairUncertain: () => base({ batches: [batch(conflictTask, "uncertain")] }),
  repairQueued: () => base({ batches: [batch(conflictTask, "pending")], runtimeBusy: true, mainBusy: "turn" }),
  repairSent: () => base({ batches: [batch(conflictTask, "sent")] }),
  repairQueuedBehind: () => base({ enable_auto_sends: false, batches: [batch(reviewTask, "blocked"), batch(conflictTask, "pending")] }),
  capped: () => base({ heldTasks: [{ task: { ...conflictTask }, held: "capped" }] }),
  person: () => base({ heldTasks: [{ task: { ...conflictTask }, held: "person" }], batches: [answered(conflictTask, "completed", QUOTE, { humanOnly: true })] }),
  personSilent: () => base({ heldTasks: [{ task: { ...conflictTask }, held: "person" }], batches: [answered(conflictTask, "completed", "", { humanOnly: true })] }),
  personTrimmed: () => base({ heldTasks: [{ task: { ...conflictTask }, held: "person" }] }),
  /** The condition changed, was answered again, then came back: the held fingerprint's own answer is the reason. */
  personReturned: () => base({ heldTasks: [{ task: { ...conflictTask }, held: "person" }], batches: [
    answered(conflictTask, "completed", "Only the owner can pick the winning side.", { id: "first", humanOnly: true }),
    answered({ ...conflictTask, fingerprint: "c2" }, "completed", "The new conflict needs a login.", { id: "second", humanOnly: true })] }),
  reviewer: () => base({ heldTasks: [{ task: { ...reviewTask }, held: "person" }], batches: [answered(reviewTask, "completed", "Dana has to dismiss the review.", { humanOnly: true })] }),
  obligationPerson: () => base({ heldTasks: [{ task: { ...choreTask }, held: "person" }], batches: [answered(choreTask, "completed", "", { humanOnly: true })] }),
  part: () => base({ batches: [answered(conflictTask, "completed", "Fixed the rest.", { waitingOn: QUOTE })] }),
  reviewPart: () => base({ batches: [answered(reviewTask, "completed", "Fixed the rest.", { waitingOn: "One thread needs Dana's call." })] }),
  pausedFailed: () => base({ hold: interruptionHold("failed"), interruption: { turnId: "t1", at: ago(60_000), kind: "failed" } }),
  pausedStopped: () => base({ hold: interruptionHold("canceled"), interruption: { turnId: "t1", at: ago(60_000), kind: "canceled" } }),
  pausedOwn: () => base({ hold: "Waiting for the batch window to close" }),
  gone: () => base({ goneAgent: { agentId: "main-agent", at: ago(60_000), reason: "No conversation found" }, runtimeReason: "The main agent's conversation no longer exists, so Follow-up stopped sending to it. Start a new agent in this workspace to continue.", batches: [batch(conflictTask, "pending")] }),
  uncertainAction: () => base({ prActions: [{ id: "a1", kind: "merge", prs: ["example/app#1"], heads: {}, createdAt: ago(60_000), state: "uncertain", result: "Check state." }] }),
} satisfies Record<string, () => Workspace>;

export type Chore = keyof typeof CHORES;
