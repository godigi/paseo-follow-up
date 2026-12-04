import { completionCheck } from "./model";
import { recoveryBatch } from "./follow-up";
import { answeredByAgent, conditionId, MAIN_WAIT, NO_PROGRESS_CAP, personPart } from "./send-decision";
import { agentCard, batchView, doneCheckLine, FINISH_ASK, FINISH_LINE, finishLine, interruptionHold, MAIN_GONE_REASON, type BatchView } from "./status";
import type { ListBatch as Batch, ListWorkspace as Workspace } from "./list";
import type { NeedItem } from "./attention";
import type { Sending } from "./sending";

/**
 * Plain words on Follow-up's chore cards (plain-words-are-drawn-never-stored, invariant 252): the Done check, stuck and
 * capped repairs, asks only a person can move, pauses and a gone chat. The data keeps the words it always had, because
 * they are compared and remembered (a dismissal's print, a Later's key, the Overseer's digest hash, routing, brief
 * lookups, stored reasons), and every surface maps them here when it draws. Only Follow-up's own sentences are mapped:
 * an agent's words are never rewritten, and anything unrecognised passes through. "The agent's words:" labels a text
 * only when the record shows the agent wrote it.
 */
export const NOT_YET = "Not yet confirmed finished";
export const CAN_CHECK = "An agent can check and confirm it";
export const ASK_TO_CHECK = "Ask an agent to check";
export const NOT_CONFIRMED = "Not confirmed finished";
export const SENDING_CHECK = "Sending the check";
export const CHECK_SENT = "Check sent, waiting for confirmation";
export const QUEUE_CHECK = "Queue another check";
export const QUEUED_FOR_YOU = "Queued for you to send";
export const CHECK_TASK = "Check the workspace is finished and confirm it";
const AGENT_WORDS = "The agent's words:";
const REFUSED = "Follow-up couldn't record the agent's answer. Check the chat, then retry.";
const MAYBE_ARRIVED = `${NOT_CONFIRMED}: the request may not have arrived`;
const NOT_THROUGH = `${NOT_CONFIRMED}: the check didn't go through`;
const COUNT = ["no", "one", "two", "three", "four", "five"];
const capitalize = (s: string) => s ? s[0]!.toUpperCase() + s.slice(1) : s;

/** What the main agent's own wait holds, said about "the agent" (shared/send-decision.ts MAIN_WAIT). */
const WAITS: [string, string][] = Object.values(MAIN_WAIT).flatMap(raw => {
  const plain = raw.replace("the main agent", "the agent");
  return [[raw, plain], [capitalize(raw), capitalize(plain)]] as [string, string][];
});

/** Follow-up's own long sentences, wherever they sit in one of its lines ("didn't send: … · tries again shortly"). */
const SENTENCES: [string, string][] = [
  [interruptionHold("failed"), "Paused: an agent stopped with an error. Check its chat before resuming."],
  [interruptionHold("canceled"), "Paused: you stopped an agent. Resume follow-up when ready."],
  [MAIN_GONE_REASON, "This agent's chat is gone, so Follow-up can't send to it. Start a new agent in this workspace to continue."],
  ...WAITS,
  ["Another batch is still open", "Another message is still open"],
  ["Resolve this batch with the main agent.", "Resolve this message with the agent."],
  ["A message is already queued or with the main agent.", "A message is already queued or with the agent."],
  ["Resolve the outstanding batch before sending another", "Resolve the outstanding message before sending another"],
  ["This batch has changed or resolved; refresh the queue", "This message has changed or resolved; refresh the queue"],
  ["This batch cannot be retried.", "This message cannot be retried."],
  ["Main agent is unavailable or moved to another workspace", "The agent is unavailable or moved to another workspace"],
  ["Main agent needs recovery", "The agent needs recovery"],
  ["Main agent is waiting for a permission or answer", "The agent is waiting for a permission or answer"],
  ["Smart Session is compacting the main agent", "Smart Session is compacting the agent"],
  ["the main agent's conversation is gone", "the agent's chat is gone"],
  // Stored by earlier releases on a message's result.
  ["Check the assigned agent before retrying this batch.", "Check the assigned agent before retrying this message."],
  ["This PR still needs repairs after three follow-up batches.", "This PR still needs repairs after three follow-up messages."],
  ["The main agent verified completion directly before this check was sent.", "An agent confirmed it before this check was sent."],
];

/** Follow-up's short lines, matched whole only, so an agent's sentence that merely contains one is left alone. */
const LINES: [RegExp, string][] = [
  [/^the main agent$/, "the agent"],
  [/^Done · the main agent finished it$/, "Done · the agent finished it"],
  [/^Waiting for the main agent to declare Done$/, NOT_YET],
  [/^The main agent declared Done\.$/, "Confirmed finished."],
  [/^Main agent is working$/, "The agent is working"],
  [/^Main agent is working on (.+)$/, "The agent is working on $1"],
  [/^(?:The main|Main) agent stopped until you answer (Q\d+)$/, "The agent stopped until you answer $1"],
  [/^Main agent is checking the work is finished$/, CHECK_SENT],
  [/^Acknowledgment was refused for agent \S+: [\s\S]*$/, REFUSED],
  [new RegExp(`^${FINISH_LINE}$`), NOT_YET],
  [new RegExp(`^${capitalize(FINISH_ASK)}$`), CAN_CHECK],
  [/^Verify the workspace is finished and declare Done$/, CHECK_TASK],
  [/^The Done check didn't go through$/, NOT_THROUGH],
  [/^Check whether the Done request arrived$/, MAYBE_ARRIVED],
  [/^(#\d+) waits on a person, not the agent$/, "$1: an agent says it can't fix this"],
  [/^(.+): waits on a person, not the agent$/, "$1: an agent says it can't fix this"],
  [/^Part of (.+) waits on a person$/, "Part of $1: an agent says it can't do this part"],
];

/** One of Follow-up's own lines in plain words; any other text exactly as given. */
export function plainText(s: string): string {
  for (const [match, words] of LINES) if (match.test(s)) return s.replace(match, words);
  let out = s;
  for (const [raw, words] of SENTENCES) if (out.includes(raw)) out = out.split(raw).join(words);
  return out;
}

/** What a chore item draws instead of its data. `check`: a stuck Done check, never called a repair. */
export type ItemPlain = { title?: string; detail?: string; blocker?: string; check?: true };
/** The item as drawn. Its key, and what dismissal and Later remember, stay the data's (shared/attention.ts needKey). */
export function drawn<I extends NeedItem>(i: I): I & { detail?: string } {
  if (!i.plain) return i;
  const { check: _check, ...words } = i.plain;
  return { ...i, ...words };
}

const said = (text: string) => `${AGENT_WORDS} ${text}`;

function stuck(b: Batch): ItemPlain {
  const answer = answeredByAgent(b);
  const result = b.result.trim();
  if (completionCheck(b)) {
    if (b.state === "uncertain") return { check: true, title: MAYBE_ARRIVED, detail: result ? plainText(result) : "Delivery wasn't confirmed." };
    if (answer) return { check: true, title: "An agent couldn't confirm this is finished", detail: result ? said(result) : "Check the chat." };
    return { check: true, title: NOT_THROUGH, detail: result ? plainText(result) : "Check the chat." };
  }
  if (b.state !== "blocked") return result ? { detail: plainText(result) } : {};
  if (answer) return { detail: result ? said(result) : "An agent reported a problem." };
  return { detail: result ? plainText(result) : "The repair is blocked. Check the chat." };
}

/**
 * Why a task waits on a person: the answer given for the condition that is held (its key and fingerprint), never a
 * later answer about another state of it. A list copy may have dropped that record (shared/history.ts): then no claim.
 */
function heldReason(w: Pick<Workspace, "batches" | "heldTasks">, taskKey: string): string {
  const task = w.heldTasks?.find(h => h.held === "person" && h.task.key === taskKey)?.task;
  const b = task ? [...w.batches].reverse().find(b => b.humanOnly && b.state === "completed" && b.tasks.some(t => conditionId(t) === conditionId(task))) : undefined;
  if (!b) return "No reason is available here.";
  return b.result.trim() ? said(b.result) : "The agent gave no reason.";
}

/** The plain words for one Needs-you item, or null when its data already reads plainly. */
export function plainNeed(i: NeedItem, w: Workspace): ItemPlain | null {
  let out: ItemPlain = {};
  switch (i.kind) {
    case "hold": case "message": case "answer": out = { detail: plainText(i.detail) }; break;
    case "retry": { const b = w.batches.find(b => b.id === i.batchId); if (b && !recoveryBatch(b)) out = stuck(b); break; }
    case "capped": out = { detail: `Still open after ${COUNT[NO_PROGRESS_CAP] ?? NO_PROGRESS_CAP} messages. Check the chat, then retry.` }; break;
    case "person": {
      const pr = i.prKey ? w.prs.find(p => p.key === i.prKey) : undefined;
      const part = i.part ? personPart(w, i.taskKey) : null;
      out = { detail: i.part ? said(part?.text ?? i.detail) : heldReason(w, i.taskKey) };
      // A review only its reviewer can change keeps saying so.
      if (!i.review) {
        const task = i.part ? [...w.batches].reverse().flatMap(b => b.tasks).find(t => t.key === i.taskKey) : w.heldTasks?.find(h => h.task.key === i.taskKey)?.task;
        const what = pr ? `#${pr.number}` : task?.title;
        if (what) out.title = i.part ? `Part of ${what}: an agent says it can't do this part` : `${what}: an agent says it can't fix this`;
      }
      break;
    }
    case "send": out = { ...(i.finish ? { title: NOT_YET, detail: CAN_CHECK, check: true as const } : {}), ...(i.blocker ? { blocker: plainText(i.blocker) } : {}) }; break;
    default: return null;
  }
  const now = i as unknown as Record<string, unknown>;
  const changed = Object.entries(out).filter(([k, v]) => k !== "check" && v !== now[k]);
  return changed.length || out.check ? { ...Object.fromEntries(changed), ...(out.check ? { check: true as const } : {}) } : null;
}

/**
 * A stuck item's move, saying what the click does: a stuck Done check only queues another one (it goes on the
 * developer's Send), and once its attempts are spent the chat is the only move. Repairs keep Retry.
 */
export function retryMove(i: Extract<NeedItem, { kind: "retry" }>): { finish: boolean; title: string; toast: string | null } {
  const finish = !!i.plain?.check;
  if (i.exhausted) return { finish, title: finish ? "Open chat" : "Open agent", toast: null };
  return finish ? { finish, title: QUEUE_CHECK, toast: QUEUED_FOR_YOU } : { finish, title: "Retry", toast: "Queued again" };
}

/** A queued or sent message's line as drawn: the Done check says whether it is going out or out. */
export function plainViewLine(v: BatchView): string {
  if (v.kind !== "finish") return v.kind === "recovery" ? v.line : plainText(v.line);
  if (v.phase === "queued") return NOT_YET;
  if (v.phase === "stuck") return plainText(v.line);
  return v.batch.state === "sending" ? SENDING_CHECK : CHECK_SENT;
}

/**
 * The settled Done check as drawn (doneCheckLine). Its reason is labelled as the agent's words only when the check's
 * record says the agent acknowledged it; an older or paged-out record gets the reason with no claim about its author.
 */
export function plainDoneLine(w: Workspace): string | null {
  if (!doneCheckLine(w)) return null;
  const reason = w.doneCheckResult!.reason.replace(/\s+/g, " ").trim();
  if (!reason) return NOT_CONFIRMED;
  const b = w.batches.find(b => b.id === w.doneCheckResult!.batchId);
  return `${NOT_CONFIRMED} · ${b?.doneCheckOutcome === "acknowledged" ? said(reason) : plainText(reason)}`;
}
/** What a finish that stated no ask says about the Done check (finishLine), as drawn. */
export function plainFinishLine(w: Workspace | null | undefined, now: number): string | null {
  if (!w || !finishLine(w, now)) return null;
  return plainDoneLine(w) ?? plainViewLine(batchView(w, now)!);
}

/** The agent card (shared/status.ts agentCard) as drawn. */
export function plainAgentCardLine(w: Workspace, now = Date.now()): { title: string; line: string } | null {
  const card = agentCard(w, now);
  if (!card) return null;
  const title = card.view.recipient === "recovery" ? card.title : card.view.phase === "sent" ? "The agent is on it" : "Queued for the agent";
  return { title, line: plainViewLine(card.view) };
}

/** Home's Sending row (shared/sending.ts) as drawn. */
export function plainSending<S extends Sending>(s: S, w: Workspace, now = Date.now()): S {
  const view = batchView(w, now);
  const line = view?.kind === "finish" && view.batch.id === s.batchId ? plainViewLine(view) : plainText(s.line);
  return { ...s, line, why: plainText(s.why) };
}

export type SendToast = { text: string; variant: "success" | "info" | "warning" | "error" };
/**
 * What a Send's reply says happened to the message. The Done check says whether it is going out or out; a reply that no
 * longer holds the record is never called sent. `to`: the workspace a repair went to, where the surface names it.
 */
export function sendToast(b: Pick<Batch, "state" | "result" | "tasks"> | undefined, to?: string): SendToast {
  if (!b) return { text: "Send requested", variant: "info" };
  const check = completionCheck(b);
  if (["sending", "sent", "completed"].includes(b.state)) {
    if (!check) return { text: to ? `Sent to ${to}` : "Sent to the agent", variant: "success" };
    return b.state === "sending" ? { text: SENDING_CHECK, variant: "info" } : { text: b.state === "sent" ? CHECK_SENT : "Check sent", variant: "success" };
  }
  if (b.state === "pending") return { text: b.result ? plainText(b.result) : "Queued. It goes out when the agent is free.", variant: "info" };
  if (b.state === "uncertain") return { text: "Delivery wasn't confirmed. Check the agent before retrying.", variant: "warning" };
  return { text: b.result ? plainText(b.result) : "The message couldn't be sent.", variant: "error" };
}

/** The main agent where a card has no title for it. */
export const plainAgentName = (w: Pick<Workspace, "mainAgentTitle">) => w.mainAgentTitle?.trim() || "the agent";
