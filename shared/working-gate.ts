import type { NeedItem } from "./attention";
import type { Needs, ReasonEntry } from "./inbox";
import type { ListWorkspace as Workspace } from "./list";
import { mainWait } from "./send-decision";

/**
 * The run-state gate (`a-working-agent-asks-only-what-it-cant-move`): Needs you is for what only the developer can
 * move, so while an agent's turn runs it holds that and nothing else. A background job left running after the turn
 * ended isn't a turn: its asks are already back, and a job that never ends hides none of them. A view, never a write: stored flags, briefs and
 * workspace items stay, and what is still true comes back when the work ends. Both halves of Needs you pass through
 * here: an agent's inbox flag (`liveFlag`, shared/inbox.ts) and its workspace's items (`needsYou`, shared/attention.ts).
 */

/** Whether only the developer can move this kind of item. A new kind has to answer before it compiles. */
export const ONLY_THE_DEVELOPER: Record<NeedItem["kind"], boolean> = {
  // Asked of the developer, or theirs alone to settle: the agent can't answer, resume, confirm or resend these.
  question: true, decision: true, answer: true, person: true, hold: true, check: true, message: true,
  // About work the agent is still on: it may change or clear them, so they're offered again once its turn ends.
  send: false, retry: false, capped: false, stuck: false, merge: false, reviewers: false,
};

export const isRunning = (status: string) => status === "running" || status === "initializing";
/**
 * An inbox row whose agent is in a turn: it reads running, and not only for the background work it ended a turn on, nor
 * while its own permission prompt is open (Paseo still reads "running" then; the workspace record reads mainBusy
 * "permission", which `mainWorking` leaves out too).
 */
export const turnRunning = (row: { status: string; backgroundWork?: number; midTurn?: boolean; awaitingPermission?: boolean }) => isRunning(row.status) && !row.awaitingPermission && (!row.backgroundWork || !!row.midTurn);

/** The main agent is in a turn of its own (or compacting inside one). */
export function mainWorking(w: Pick<Workspace, "mainBusy" | "runtimeBusy" | "backgroundBusy">): boolean {
  const wait = mainWait(w);
  return wait === "turn" || wait === "compacting";
}

/** The workspace items that stay while its main agent works. */
export const itemsWhileWorking = (items: readonly NeedItem[]): NeedItem[] => items.filter(i => ONLY_THE_DEVELOPER[i.kind]);

type CardFacts = { kind: string; state: string; source?: string; questionIds?: string[]; at?: string };
/** An open card that asks what only the developer can give: tracked questions, a decision, or an action of theirs. */
const developersAsk = (b: CardFacts | null) => !!b && b.state === "open" && (!!b.questionIds?.length || b.source !== "none" && (b.kind === "decision" || b.kind === "action"));
/** Cards about the run itself; a newer turn drops the stale ones separately (RUN_STATE_REASONS, running-is-not-stale). */
const RUN_CARDS = ["permission", "error", "paused"];

/**
 * The flag and card of an agent in a turn. Stay: a permission, a failure or pause (judged by the run-state rule), and
 * the finish that carries the developer's own ask. A finish newer than the turn's start is that turn ending before
 * Paseo stops reading "running": news, kept with its card, as is any finish while the start is unknown (unknown is not
 * off). PR facts, PR news and a review or reviewers ask wait.
 */
export function flagsWhileWorking<B extends CardFacts>(needs: Needs | null, brief: B | null, turnStartedAt: string | null): { needs: Needs | null; brief: B | null } {
  const ofThisTurn = (r: ReasonEntry) => r.reason === "finished" && (!turnStartedAt || r.at >= turnStartedAt);
  const asked = developersAsk(brief);
  const ended = !!needs?.reasons.some(ofThisTurn);
  const card = brief && (asked || ended || RUN_CARDS.includes(brief.kind)) ? brief : null;
  if (!needs) return { needs, brief: card };
  let reasons = needs.reasons.filter(r => r.reason === "permission" || r.reason === "error" || r.reason === "paused" || r.reason === "finished" && (asked || ofThisTurn(r)));
  // The developer's ask never leaves with the flag that happened to carry it (finish flags off, a quiet finish).
  if (!reasons.length && asked) reasons = needs.reasons;
  if (reasons.length === needs.reasons.length) return { needs, brief: card };
  return { needs: reasons.length ? { reasons, since: reasons.map(r => r.at).sort()[0]! } : null, brief: card };
}
