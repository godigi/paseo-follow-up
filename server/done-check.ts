import { randomUUID } from "node:crypto";
import { completionCheck, settledWithoutDone, undeclaredReason, type Batch, type Task, type Workspace } from "../shared/model";
import { conditionId } from "../shared/send-decision";
import { DONE_ASKS_MAX } from "../shared/status";
import { splitBatchText } from "../shared/legacy";
import { messageSender, workItems } from "../shared/message-sender";
import { envelopeParts } from "../shared/queue";
import { startsTurn } from "./turn-timeline";

/**
 * The Done check's writes after it settled (a-settled-done-check-is-not-asked-again). An agent that was asked to check
 * and declare Done and didn't declare it has answered: the same check isn't queued again until what was finished changes
 * (the completion task's fingerprint) or the developer asks again. What surfaces say about it is shared/status.ts.
 */

/**
 * The settled Done check that still stands: the newest one the agent was asked and didn't answer with Done, for the
 * finished work the workspace shows now (`check`, its completion task; none while there's new work).
 */
export function standingDoneCheck(w: Pick<Workspace, "batches">, check: Task | undefined): Workspace["doneUndeclared"] {
  if (!check) return null;
  const id = conditionId(check);
  const b = w.batches.findLast(b => settledWithoutDone(b) && !b.askedAgain && b.tasks.some(t => conditionId(t) === id));
  // What surfaces read goes on the workspace itself: the batch is history, which list copies cut (shared/history.ts).
  return b ? { batchId: b.id, reason: undeclaredReason(b), at: b.settledAt, attempts: b.attempts } : null;
}

/** The actual prompt in the bounded turn read, past provider wrappers and Stop-hook bookkeeping. */
export function doneCheckPromptId(items: readonly unknown[]): string | null {
  const prompt = workItems(items).findLast(item => {
    if (!startsTurn(item)) return false;
    const { text } = item as { text?: unknown };
    if (typeof text !== "string") return true;
    const sender = messageSender(text);
    return sender.kind !== "system" || sender.source !== "harness";
  }) as { type?: string; text?: unknown } | undefined;
  if (prompt?.type !== "user_message" || typeof prompt.text !== "string" || envelopeParts(prompt.text).length !== 1) return null;
  return splitBatchText(prompt.text)?.id ?? null;
}

export function isSentDoneCheck(w: Workspace | null, agentId: string, batchId: string): boolean {
  return !!w?.batches.some(b => b.id === batchId && (b.recipientAgentId ?? w.mainAgentId) === agentId &&
    completionCheck(b) && (b.sentAt || b.state === "sending" || b.state === "uncertain"));
}

/** Done was declared: every settled Done check is answered, so a Done taken back later never reads as not declared. */
export function markDeclared(w: Pick<Workspace, "batches">): void {
  for (const b of w.batches) if (settledWithoutDone(b)) b.undeclared = false;
}

/** Whether the developer can ask for this Done check again: it stands undeclared, or the agent answered it blocked. */
export const canAskAgain = (w: Pick<Workspace, "completion" | "doneUndeclared">, b: Batch): boolean =>
  completionCheck(b) && !w.completion && !b.askedAgain && (b.id === w.doneUndeclared?.batchId || b.state === "blocked" && !b.movedOn);

/**
 * The developer's Ask again (or Retry): the settled check is marked asked again, keeping the agent's answer as its
 * record, and a new one is queued. Returns the queued check, which still only goes out on a Send.
 */
export function askAgain(w: Workspace, b: Batch, now: number): Batch {
  if (b.attempts >= DONE_ASKS_MAX) throw new Error("The main agent was asked three times. Talk to it in its chat.");
  const at = new Date(now).toISOString();
  const conditions = new Set(b.tasks.map(conditionId));
  for (const previous of w.batches) {
    if (!completionCheck(previous) || !["completed", "blocked"].includes(previous.state) ||
        !previous.tasks.every(task => conditions.has(conditionId(task)))) continue;
    // Older attempts at the same check must yield too, or their delivery cancels the replacement on refresh.
    previous.askedAgain = true;
    if (previous.state === "blocked" && !previous.movedOn) previous.movedOn = { at, why: "retried", reason: "Asked again." };
  }
  w.doneUndeclared = null; w.completion = null; w.declaration = null;
  // What's finished changed meanwhile and its own check is already queued: that one is the ask.
  const queued = w.batches.find(x => x.state === "pending" && completionCheck(x));
  if (queued) return queued;
  const next: Batch = { id: randomUUID(), messageId: randomUUID(), tasks: b.tasks, state: "pending", attempts: b.attempts + 1, createdAt: at, sentAt: null, settledAt: null, result: "", recipientAgentId: null, contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [] };
  w.batches.push(next);
  return next;
}
